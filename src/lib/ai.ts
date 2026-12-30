import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import type { z } from "zod";
import { q } from "@/lib/db";
import { errorText, logFallback } from "@/lib/health";
import { getSettings } from "@/lib/settings";
import { etDay } from "@/lib/time";

// All AI calls go through here. Each call is checked against the daily spend
// cap first and logged with its cost afterwards (ai_usage, append-only).
// Work that meets the cap is not dropped: the caller keeps it queued and it
// runs after the reset at midnight Eastern Time.
//
// The key is read from ANTHROPIC_API_KEY by the SDK. It is never logged.

export type Effort = "low" | "medium" | "high";

/** US dollars per million tokens. Checked against Anthropic's price list on the date below. */
export const AI_PRICES = {
  asOf: "2026-12-29",
  perMTok: {
    "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
    "claude-opus-5-6": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
    "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
    "claude-opus-5": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
    "claude-opus-4-8": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
    "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
    "claude-sonnet-5": { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
  } as Record<string, { input: number; output: number; cacheRead: number; cacheWrite: number }>,
  /** Used for a model missing from the table, so the cap errs on the safe side. */
  unknownModel: { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 },
  /** Per web search; the text a search returns is billed as input tokens on top. */
  webSearch: 0.01,
};

export interface AiUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  webSearches?: number;
}

export function priceFor(model: string) {
  return AI_PRICES.perMTok[model] ?? AI_PRICES.unknownModel;
}

export function costUsd(model: string, u: AiUsage): number {
  const p = priceFor(model);
  return (u.input * p.input + u.output * p.output + u.cacheRead * p.cacheRead + u.cacheWrite * p.cacheWrite) / 1e6 + (u.webSearches ?? 0) * AI_PRICES.webSearch;
}

/** The most a call could cost: every input character a token third, and all of max_tokens used. */
export function worstCaseCost(model: string, promptChars: number, maxTokens: number): number {
  const p = priceFor(model);
  return (Math.ceil(promptChars / 3) * p.input + maxTokens * p.output) / 1e6;
}

export interface StructuredRequest<T> {
  model: string;
  system: string;
  user: string;
  schema: z.ZodType<T>;
  maxTokens: number;
  effort: Effort;
  timeoutMs: number;
  /** Ask the API to re-run on its default substitute model if the first declines. */
  useFallbacks: boolean;
  /** Let the model search the web (run by Anthropic), leaving out the sites listed. */
  webSearch?: { maxUses: number; blockedDomains: string[] };
}

export interface StructuredResponse<T> {
  parsed: T | null;
  modelServed: string;
  stopReason: string | null;
  usage: AiUsage;
}

/** The part that talks to the model. Swapped for a fake in tests. */
export interface AiBackend {
  structured<T>(req: StructuredRequest<T>): Promise<StructuredResponse<T>>;
}

let sdk: Anthropic | null = null;

/** How often a long search turn that the API pauses is carried on. */
const MAX_CONTINUES = 2;

/**
 * A structured answer with web search. The answer is the last text block (text
 * before it is the model's own notes), so the parse helper, which reads the
 * first one, cannot be used. A turn the API pauses is sent back as it came.
 */
export async function withWebSearch<T>(client: Pick<Anthropic, "messages">, req: StructuredRequest<T>, search: NonNullable<StructuredRequest<T>["webSearch"]>): Promise<StructuredResponse<T>> {
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, webSearches: 0 };
  const messages: Anthropic.MessageParam[] = [{ role: "user", content: req.user }];
  const until = Date.now() + req.timeoutMs;
  for (let turn = 0; ; turn++) {
    const r = await client.messages.create(
      {
        model: req.model,
        max_tokens: req.maxTokens,
        system: req.system,
        messages,
        output_config: { effort: req.effort, format: zodOutputFormat(req.schema) },
        tools: [{ type: "web_search_20260318", name: "web_search", max_uses: search.maxUses, blocked_domains: search.blockedDomains, allowed_callers: ["direct"] }],
      },
      { timeout: Math.max(1000, until - Date.now()), maxRetries: 0 },
    ).catch((e: unknown) => {
      // The first part was already used and billed: a plain error makes the caller count the amount set aside.
      if (turn > 0) throw new Error(`a paused search could not be carried on: ${errorText(e)}`);
      throw e;
    });
    usage.input += r.usage.input_tokens;
    usage.output += r.usage.output_tokens;
    usage.cacheRead += r.usage.cache_read_input_tokens ?? 0;
    usage.cacheWrite += r.usage.cache_creation_input_tokens ?? 0;
    usage.webSearches += r.usage.server_tool_use?.web_search_requests ?? 0;
    if (r.stop_reason === "pause_turn" && turn < MAX_CONTINUES && until - Date.now() > 5000) {
      messages.push({ role: "assistant", content: r.content });
      continue;
    }
    return { parsed: r.stop_reason === "end_turn" ? parseLastText(req.schema, r.content) : null, modelServed: r.model, stopReason: r.stop_reason, usage };
  }
}

/** The structured answer in the last text block, or null when it does not fit the schema. */
export function parseLastText<T>(schema: z.ZodType<T>, content: { type: string; text?: string }[]): T | null {
  const text = content.filter((b) => b.type === "text").at(-1)?.text;
  if (!text) return null;
  try {
    const r = schema.safeParse(JSON.parse(text));
    return r.success ? r.data : null;
  } catch {
    return null; // not JSON: reported by the caller as "no usable answer"
  }
}

const anthropicBackend: AiBackend = {
  async structured<T>(req: StructuredRequest<T>): Promise<StructuredResponse<T>> {
    if (!sdk) sdk = new Anthropic({ maxRetries: 1 });
    const usageOf = (u: {
      input_tokens: number;
      output_tokens: number;
      cache_read_input_tokens?: number | null;
      cache_creation_input_tokens?: number | null;
    }): AiUsage => ({
      input: u.input_tokens,
      output: u.output_tokens,
      cacheRead: u.cache_read_input_tokens ?? 0,
      cacheWrite: u.cache_creation_input_tokens ?? 0,
    });
    if (req.webSearch) return withWebSearch(sdk, req, req.webSearch);
    if (req.useFallbacks) {
      const r = await sdk.beta.messages.parse(
        {
          model: req.model,
          max_tokens: req.maxTokens,
          betas: ["server-side-fallback-2026-07-01"],
          fallbacks: "default",
          system: req.system,
          messages: [{ role: "user", content: req.user }],
          output_config: { effort: req.effort, format: betaZodOutputFormat(req.schema) },
        },
        { timeout: req.timeoutMs },
      );
      return { parsed: (r.parsed_output as T | null) ?? null, modelServed: r.model, stopReason: r.stop_reason, usage: usageOf(r.usage) };
    }
    const r = await sdk.messages.parse(
      {
        model: req.model,
        max_tokens: req.maxTokens,
        system: req.system,
        messages: [{ role: "user", content: req.user }],
        output_config: { effort: req.effort, format: zodOutputFormat(req.schema) },
      },
      { timeout: req.timeoutMs },
    );
    return { parsed: (r.parsed_output as T | null) ?? null, modelServed: r.model, stopReason: r.stop_reason, usage: usageOf(r.usage) };
  },
};

let backend: AiBackend = anthropicBackend;
let keyCheck: () => boolean = () => !!process.env.ANTHROPIC_API_KEY;

/** Tests only: replace the model backend (and pretend a key is present). */
export function setAiBackendForTests(fake: AiBackend | null, hasKey = true): void {
  backend = fake ?? anthropicBackend;
  keyCheck = fake ? () => hasKey : () => !!process.env.ANTHROPIC_API_KEY;
}

export function aiKeyPresent(): boolean {
  return keyCheck();
}

/** Dollars spent on a day (Eastern Time), in all or by one desk's purposes (for example "news."). */
export async function spentOn(day: string = etDay(), purposePrefix?: string): Promise<number> {
  const [r] = await q<{ s: string | null }>(
    "SELECT sum(cost_usd)::text AS s FROM ai_usage WHERE et_day = $1 AND ($2::text IS NULL OR purpose LIKE $2::text || '%')",
    [day, purposePrefix ?? null],
  );
  return Number(r?.s ?? 0);
}

/** Plain names for what each AI request was for. */
export const AI_PURPOSE_LABEL: Record<string, string> = {
  "gap.triage": "Cross-venue matching: first pass",
  "gap.final": "Cross-venue matching: careful check",
  "news.triage": "News: first pass",
  "news.final": "News: careful reading",
  "odds.forecast": "AI odds log: forecasts with web search (no calls)",
};

export interface SpendRow {
  purpose: string;
  label: string;
  today: number;
  todayRequests: number;
  week: number;
  weekRequests: number;
  all: number;
  allRequests: number;
  failed: number;
}

/** AI spend by purpose: today (ET), the last 7 days including today, and all time. */
export async function spendByPurpose(day: string = etDay()): Promise<SpendRow[]> {
  const rows = await q<{ purpose: string; today: string; today_n: string; week: string; week_n: string; all_usd: string; all_n: string; failed: string }>(
    `SELECT purpose,
       COALESCE(sum(cost_usd) FILTER (WHERE et_day = $1::date), 0)::text AS today,
       count(*) FILTER (WHERE et_day = $1::date)::text AS today_n,
       COALESCE(sum(cost_usd) FILTER (WHERE et_day > $1::date - 7), 0)::text AS week,
       count(*) FILTER (WHERE et_day > $1::date - 7)::text AS week_n,
       COALESCE(sum(cost_usd), 0)::text AS all_usd,
       count(*)::text AS all_n,
       count(*) FILTER (WHERE outcome <> 'ok')::text AS failed
     FROM ai_usage GROUP BY purpose ORDER BY sum(cost_usd) DESC NULLS LAST`,
    [day],
  );
  return rows.map((r) => ({
    purpose: r.purpose,
    label: AI_PURPOSE_LABEL[r.purpose] ?? r.purpose,
    today: Number(r.today),
    todayRequests: Number(r.today_n),
    week: Number(r.week),
    weekRequests: Number(r.week_n),
    all: Number(r.all_usd),
    allRequests: Number(r.all_n),
    failed: Number(r.failed),
  }));
}

/**
 * The daily cap is shared between the desks that use AI, so one cannot starve
 * the other: the news desk and the AI odds log each have their own share, and
 * matching has the rest.
 */
export type BudgetGroup = "matching" | "news" | "odds";
const GROUP_PREFIX: Record<BudgetGroup, string> = { matching: "gap.", news: "news.", odds: "odds." };
const GROUP_NAME: Record<BudgetGroup, string> = { matching: "cross-venue matching's", news: "the news desk's", odds: "the AI odds log's" };

export function groupCapUsd(group: BudgetGroup, ai: { dailyCapUsd: number; newsShare: number; oddsShare?: number }): number {
  const news = Math.min(1, Math.max(0, ai.newsShare));
  const odds = Math.min(1 - news, Math.max(0, ai.oddsShare ?? 0));
  return ai.dailyCapUsd * (group === "news" ? news : group === "odds" ? odds : 1 - news - odds);
}

export type AiFailure =
  | "no key"
  | "cap reached"
  | "refused"
  | "no usable answer"
  | "key rejected"
  | "out of credit"
  | "rate limited"
  | "error";

/** Failures of the service, not of one question: a job stops asking and leaves its work waiting. */
export const AI_HALTS: readonly AiFailure[] = ["no key", "cap reached", "key rejected", "out of credit", "rate limited"];
/** The halts that mean something is wrong. Reaching the cap is the plan working. */
export const AI_DOWN: readonly AiFailure[] = AI_HALTS.filter((k) => k !== "cap reached");

export type AiResult<T> =
  | { ok: true; value: T; model: string; costUsd: number; searches: number }
  | { ok: false; kind: AiFailure; message: string; costUsd: number };

// Reservations for calls in flight in this process, so calls made side by side
// cannot together overshoot the cap.
let reservedUsd = 0;

export interface AiCall<T> extends Omit<StructuredRequest<T>, "useFallbacks"> {
  /** What this call is for, for the spend log (for example "gap.triage"). */
  purpose: string;
  /** Which share of the daily cap the call draws on. Matching when not given. */
  budget?: BudgetGroup;
  useFallbacks?: boolean;
  /** Dollars to set aside while the call runs. Needed with web search, whose results add input the prompt does not show. */
  reserveUsd?: number;
}

// Reservations by group, for calls in flight in this process.
const reservedBy: Record<BudgetGroup, number> = { matching: 0, news: 0, odds: 0 };

/**
 * One structured AI call: cap check, call, cost log. Never throws for the
 * expected failures; the caller decides whether the work waits or is retried.
 */
export async function aiStructured<T>(call: AiCall<T>): Promise<AiResult<T>> {
  if (!aiKeyPresent()) {
    return { ok: false, kind: "no key", message: "ANTHROPIC_API_KEY is not set in Vercel", costUsd: 0 };
  }
  const day = etDay();
  const ai = (await getSettings()).ai;
  const cap = ai.dailyCapUsd;
  const group: BudgetGroup = call.budget ?? "matching";
  const reserve = call.reserveUsd ?? worstCaseCost(call.model, call.system.length + call.user.length, call.maxTokens);
  const spent = await spentOn(day);
  if (spent + reservedUsd + reserve > cap + 1e-9) {
    return {
      ok: false,
      kind: "cap reached",
      message: `daily AI spend cap of $${cap.toFixed(2)} reached ($${spent.toFixed(2)} spent today); waiting for the reset at midnight ET`,
      costUsd: 0,
    };
  }
  const groupCap = groupCapUsd(group, ai);
  const groupSpent = await spentOn(day, GROUP_PREFIX[group]);
  if (groupSpent + reservedBy[group] + reserve > groupCap + 1e-9) {
    return {
      ok: false,
      kind: "cap reached",
      message: `${GROUP_NAME[group]} share of today's AI spend ($${groupCap.toFixed(2)} of the $${cap.toFixed(2)} cap) is used up ($${groupSpent.toFixed(2)} spent); waiting for the reset at midnight ET`,
      costUsd: 0,
    };
  }
  reservedUsd += reserve;
  reservedBy[group] += reserve;
  const log = async (served: string | null, u: AiUsage, cost: number, outcome: string, detail: string | null) => {
    await q(
      `INSERT INTO ai_usage (et_day, purpose, model_requested, model_served, input_tokens, output_tokens,
         cache_read_tokens, cache_write_tokens, cost_usd, outcome, detail)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [day, call.purpose, call.model, served, u.input, u.output, u.cacheRead, u.cacheWrite, cost, outcome, detail],
    );
  };
  const zero: AiUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  try {
    const r = await backend.structured<T>({ ...call, useFallbacks: call.useFallbacks ?? false });
    // If a substitute model answered, price at the dearer of the two (safe side for the cap).
    const cost = Math.max(costUsd(call.model, r.usage), costUsd(r.modelServed, r.usage));
    if (!(r.modelServed in AI_PRICES.perMTok)) {
      await logFallback("ai", `No price on file for model "${r.modelServed}"; costed at the highest rate so the cap stays safe`);
    }
    if (r.stopReason === "refusal") {
      await log(r.modelServed, r.usage, cost, "refused", null);
      return { ok: false, kind: "refused", message: "the model declined to answer", costUsd: cost };
    }
    if (r.parsed === null || r.stopReason === "max_tokens") {
      const why = r.stopReason === "max_tokens" ? "the answer was cut off at the length limit" : "the answer did not fit the expected form";
      await log(r.modelServed, r.usage, cost, "no usable answer", why);
      return { ok: false, kind: "no usable answer", message: why, costUsd: cost };
    }
    const searches = r.usage.webSearches ?? 0;
    await log(r.modelServed, r.usage, cost, "ok", call.webSearch ? `${searches} web search(es)` : null);
    return { ok: true, value: r.parsed, model: r.modelServed, costUsd: cost, searches };
  } catch (e) {
    let kind: AiFailure = "error";
    if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) kind = "key rejected";
    else if (e instanceof Anthropic.RateLimitError) kind = "rate limited";
    else if (/credit balance is too low/i.test(errorText(e))) kind = "out of credit"; // sent as a plain 400
    const message =
      kind === "key rejected"
        ? "Anthropic rejected the API key"
        : kind === "out of credit"
          ? "the Anthropic account is out of credit; AI work waits until credit is added (console.anthropic.com, Billing)"
        : e instanceof Anthropic.APIError
          ? `Anthropic API error ${e.status ?? ""}: ${errorText(e)}`.trim()
          : errorText(e);
    // A search call that timed out or lost its connection may still be billed, and its size is not
    // known. Count the whole amount set aside, so real spending cannot slip past the cap unseen.
    const answered = e instanceof Anthropic.APIError && e.status !== undefined;
    const cost = call.webSearch && !answered ? reserve : 0;
    await log(null, zero, cost, kind, `${cost > 0 ? `counted at the $${cost.toFixed(2)} set aside; real cost not known. ` : ""}${message}`.slice(0, 500));
    return { ok: false, kind, message, costUsd: cost };
  } finally {
    reservedUsd -= reserve;
    reservedBy[group] -= reserve;
  }
}
