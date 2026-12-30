import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";

// The AI odds log, against a real Postgres, with stand-ins for the AI and the
// venues (no network, no spend).
process.env.DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? "postgres://predict:predict@localhost:5432/predict_test";

const { closePool, ensureMigrated, getPool, q, resetForTests } = await import("@/lib/db");
const { saveCatalogue, saveSnapshots, saveResolution } = await import("@/lib/store");
const { DEFAULT_SETTINGS, setSetting } = await import("@/lib/settings");
const { aiStructured, costUsd, groupCapUsd, parseLastText, setAiBackendForTests, spentOn, withWebSearch } = await import("@/lib/ai");
const { polyusFeeTerms } = await import("@/rules/fees");
const { rulesManifest } = await import("@/rules/version");
const { setLiveReaderForTests } = await import("@/desks/single");
const { askWave, drawOdds, oddsUniverse, whatIfBet } = await import("@/desks/odds/desk");
const { ODDS_RULES } = await import("@/desks/odds/rules");
const { ODDS_VERSION, OddsSchema, oddsText } = await import("@/desks/odds/prompt");
const { groupedInterval, loadOdds, oddsStatus, oddsVerdict, scoreOdds, summarizeOdds, whatIfPnl } = await import("@/desks/odds/score");
const { runJob } = await import("@/jobs/runner");
const { ODDS_JOB, oddsJob } = await import("@/jobs/odds");
const { etHour } = await import("@/lib/time");
import type { AiBackend, StructuredRequest, StructuredResponse } from "@/lib/ai";
import type { LiveBooks } from "@/desks/single";
import type { OddsCandidate } from "@/desks/odds/desk";
import type { OddsRow } from "@/desks/odds/score";
import type { CatalogueRecord, Snapshot } from "@/venues/types";

const wipe = () =>
  getPool().query(
    `TRUNCATE ai_odds, call_notes, calls, rule_versions, ai_usage, snapshot_passes, settings, settings_log, source_health, source_events,
       job_state, job_runs, markets, market_versions, price_snapshots, resolutions, series_versions RESTART IDENTITY CASCADE`,
  );
beforeAll(async () => {
  await resetForTests();
  await ensureMigrated();
});
beforeEach(async () => {
  await wipe();
  setAiBackendForTests(null);
  setLiveReaderForTests(null);
});
afterAll(async () => {
  setAiBackendForTests(null);
  setLiveReaderForTests(null);
  await closePool();
});

const policy = DEFAULT_SETTINGS.mi_policy;
const hours = (h: number) => new Date(Date.now() + h * 3_600_000);
const market = (marketId: string, over: Partial<CatalogueRecord> = {}): CatalogueRecord => ({
  venue: "polyus", marketId, eventId: `ev-${marketId}`, seriesId: null, title: `Will ${marketId} happen?`, subtitle: null,
  rulesPrimary: `Resolves Yes if ${marketId} happens.`, rulesSecondary: null, settlementSources: null, contractTermsUrl: null,
  venueCategory: "politics", openTime: null, closeTime: hours(72).toISOString(), expectedResolveTime: null, latestResolveTime: null,
  status: "MARKET_STATUS_OPEN", feeSchedule: { model: "quadratic", venueFeeType: "theta", coefficient: 0.11, multiplier: null, source: "test" },
  url: null, raw: {}, ...over,
});
const snap = (marketId: string, bid: number, ask: number, source: "book" | "list" = "book", readAt = new Date(Date.now() - 1000)): Snapshot => ({
  venue: "polyus", marketId, readAt, source, yesBid: bid, yesAsk: ask, noBid: 1 - ask, noAsk: 1 - bid, lastPrice: bid, yesBidSize: 5000,
  yesAskSize: 5000, yesBids: [[bid, 5000]], yesAsks: [[ask, 5000]], volume: 1000, volume24h: 100, openInterest: 10, status: "open",
});
const cand = (marketId: string, over: Partial<OddsCandidate> = {}): OddsCandidate => ({ venue: "polyus", marketId, eventKey: `ev-${marketId}`, category: "politics", ...over });
const seed = async (recs: CatalogueRecord[], bid = 0.4, ask = 0.42) => {
  await saveCatalogue(recs, policy);
  await saveSnapshots(recs.map((r) => snap(r.marketId, bid, ask, "list")));
};
const books = (price: (id: string) => [number, number] = () => [0.4, 0.42]) =>
  setLiveReaderForTests(async (targets) => {
    const out: LiveBooks = { books: new Map(), fees: new Map(), errors: [] };
    for (const t of targets) {
      out.books.set(`${t.venue}|${t.marketId}`, snap(t.marketId, ...price(t.marketId)));
      out.fees.set(`${t.venue}|${t.marketId}`, polyusFeeTerms(0.11));
    }
    return out;
  });
const answer = (pct = 60) => ({ chance_yes_percent: pct, confidence: "medium", saw_market_odds: false, why: "Because." });
function fakeAi(script: (n: number) => Partial<StructuredResponse<unknown>> | Error) {
  const seen: StructuredRequest<unknown>[] = [];
  const backend: AiBackend = {
    async structured<X>(req: StructuredRequest<X>): Promise<StructuredResponse<X>> {
      seen.push(req as StructuredRequest<unknown>);
      const r = script(seen.length);
      if (r instanceof Error) throw r;
      return { parsed: null, modelServed: req.model, stopReason: "end_turn", usage: { input: 10_000, output: 1000, cacheRead: 0, cacheWrite: 0, webSearches: 2 }, ...r } as StructuredResponse<X>;
    },
  };
  setAiBackendForTests(backend);
  return seen;
}
const ask = (t: OddsCandidate[]) => askWave(t, { deadline: Date.now() + 60_000 }, () => true);

describe("drawing the day's markets", () => {
  it("draws one market per event, categories in turn, the same way every time", () => {
    const u = [
      ...Array.from({ length: 30 }, (_, i) => cand(`w${i}`, { category: "weather" })),
      ...Array.from({ length: 10 }, (_, i) => cand(`rung${i}`, { eventKey: "cpi", category: "inflation" })),
      ...Array.from({ length: 3 }, (_, i) => cand(`p${i}`)),
    ];
    const d = drawOdds("2026-12-30", u, 8);
    expect(d).toHaveLength(8);
    expect(d.filter((c) => c.eventKey === "cpi")).toHaveLength(1);
    expect(new Set(d.slice(0, 3).map((c) => c.category)).size).toBe(3);
    expect(d.filter((c) => c.category === "politics")).toHaveLength(3);
    expect(drawOdds("2026-12-30", [...u].reverse(), 8)).toEqual(d);
    expect(drawOdds("2026-12-31", u, 8)).not.toEqual(d);
    expect(drawOdds("2026-12-30", [])).toEqual([]);
  });

  it("keeps out markets that are too soon, too late, thin, near-certain, wide, stale, sports, resolved, or on an event already asked", async () => {
    await seed([
      market("good"), market("soon", { closeTime: hours(6).toISOString() }), market("late", { closeTime: hours(24 * 20).toISOString() }),
      market("sport", { venueCategory: "sports" }), market("done"), market("asked"), market("thin"),
    ]);
    await saveCatalogue([market("sure"), market("wide"), market("stale")], policy);
    await saveSnapshots([snap("sure", 0.97, 0.98, "list"), snap("wide", 0.4, 0.5, "list"), snap("stale", 0.4, 0.42, "list", hours(-10))]);
    await q("UPDATE markets SET last_volume_24h = 100");
    await q("UPDATE markets SET last_volume_24h = 5, watched = false WHERE market_id = 'thin'");
    await q("UPDATE markets SET resolved = true WHERE market_id = 'done'");
    books();
    fakeAi(() => ({ parsed: answer() }));
    expect((await ask([cand("asked")])).logged).toBe(1);
    expect((await oddsUniverse()).map((c) => c.marketId)).toEqual(["good"]);
  });
});

describe("asking and logging", () => {
  it("logs the odds beside the live price, never shows the AI the price, and writes no call", async () => {
    await seed([market("a")]);
    books(() => [0.4137, 0.4239]);
    const seen = fakeAi(() => ({ parsed: answer(60) }));
    const r = await ask([cand("a")]);
    expect(r).toMatchObject({ logged: 1, searches: 2, errors: [], skipped: {}, stopped: null });
    const text = `${seen[0]!.system}\n${seen[0]!.user}`;
    expect(text).toContain("Resolves Yes if a happens.");
    for (const p of ["0.41", "0.42", "41.3", "42.3", "41¢", "42¢", "0.58", "volume"]) expect(text).not.toContain(p);
    expect(seen[0]!.webSearch).toMatchObject({ maxUses: 3 });
    expect(seen[0]!.webSearch!.blockedDomains).toContain("kalshi.com");
    const [row] = await loadOdds();
    expect(row).toMatchObject({ marketId: "a", ourProbYes: 0.6, yesBid: 0.4137, yesAsk: 0.4239, version: ODDS_VERSION, searches: 2, outcome: null });
    expect(row!.whatIf).toMatchObject({ side: "yes" });
    expect(row!.whatIf!.cost + row!.whatIf!.fee).toBeLessThanOrEqual(100);
    // The input, output and two searches are all in the cost.
    expect(row!.costUsd).toBeCloseTo(0.04 + 0.02 + 0.02, 6);
    expect(await spentOn(undefined, "odds.")).toBeCloseTo(0.08, 6);
    expect(await q("SELECT 1 FROM calls")).toHaveLength(0);
    expect(await q("SELECT 1 FROM rule_versions")).toHaveLength(0);
  });

  it("skips a market whose live price has moved out of range or gone wide, without paying for an answer", async () => {
    await seed([market("hi"), market("wide")]);
    books((id) => (id === "hi" ? [0.97, 0.98] : [0.4, 0.5]));
    const seen = fakeAi(() => ({ parsed: answer() }));
    const r = await ask([cand("hi"), cand("wide")]);
    expect(seen).toHaveLength(0);
    expect(r.logged).toBe(0);
    expect(r.handled.sort()).toEqual(["polyus|hi", "polyus|wide"]);
  });

  it("asks about an event once, ever, and rows can never be changed", async () => {
    await seed([market("a"), market("b", { eventId: "ev-a" })]);
    books();
    fakeAi(() => ({ parsed: answer() }));
    await ask([cand("a")]);
    expect((await ask([cand("b", { eventKey: "ev-a" })])).logged).toBe(0);
    expect(await loadOdds()).toHaveLength(1);
    await expect(q("UPDATE ai_odds SET our_prob_yes = 0.9")).rejects.toThrow(/append-only/);
    await expect(q("DELETE FROM ai_odds")).rejects.toThrow(/append-only/);
  });

  it("stores no forecast for an unusable answer, and keeps odds between 1 and 99 percent", async () => {
    await seed([market("a"), market("b"), market("c")]);
    books();
    fakeAi((n) => (n === 1 ? { parsed: null } : { parsed: answer(n === 2 ? 140 : 100) }));
    const r = await ask([cand("a")]);
    expect(r.skipped).toEqual({ "AI: no usable answer": 1 });
    expect((await ask([cand("b")])).logged).toBe(0);
    expect((await ask([cand("c")])).logged).toBe(1);
    expect((await loadOdds()).map((x) => x.ourProbYes)).toEqual([0.99]);
  });

  it("stops at its own share of the cap and leaves the market waiting", async () => {
    await setSetting("ai", { ...DEFAULT_SETTINGS.ai, dailyCapUsd: 5, newsShare: 0.2, oddsShare: 0.1 }); // $0.50, under one call's $0.60
    await seed([market("a")]);
    books();
    const seen = fakeAi(() => ({ parsed: answer() }));
    const r = await ask([cand("a")]);
    expect(seen).toHaveLength(0);
    expect(r.stopped).toMatchObject({ kind: "cap reached" });
    expect(r.handled).toEqual([]);
  });

  it("stops when the account is out of credit, keeps the market waiting and charges nothing", async () => {
    await seed([market("a")]);
    books();
    fakeAi(() => Anthropic.APIError.generate(400, { type: "error", error: { type: "invalid_request_error", message: "Your credit balance is too low to access the Anthropic API." } }, undefined, new Headers()));
    const r = await ask([cand("a")]);
    expect(r.stopped).toMatchObject({ kind: "out of credit", message: expect.stringMatching(/out of credit/) });
    expect(r).toMatchObject({ handled: [], logged: 0, costUsd: 0 });
    expect(await spentOn(undefined, "odds.")).toBe(0);
  });

  it("reports a broken account even when part of the wave met the cap first", async () => {
    await setSetting("ai", { ...DEFAULT_SETTINGS.ai, dailyCapUsd: 5, newsShare: 0.2, oddsShare: 0.2 }); // $1.00: room for one of the two
    await seed([market("a"), market("b")]);
    books();
    // Fails only after a moment, as the real service does, so both questions are in hand at once.
    let asked = 0;
    setAiBackendForTests({
      structured: async () => {
        asked += 1;
        await new Promise((done) => setTimeout(done, 300));
        throw Anthropic.APIError.generate(400, { type: "error", error: { type: "invalid_request_error", message: "Your credit balance is too low to access the Anthropic API." } }, undefined, new Headers());
      },
    });
    const r = await ask([cand("a"), cand("b")]);
    expect(asked).toBe(1);
    expect(r.stopped).toMatchObject({ kind: "out of credit" });
    expect(r.handled).toEqual([]);
  });

  it("runs as a job: up to the day's number, no market twice, and off when its share is 0", async () => {
    const recs = Array.from({ length: 6 }, (_, i) => market(`m${i}`));
    await seed(recs);
    await q("UPDATE markets SET last_volume_24h = 100");
    books();
    const seen = fakeAi(() => ({ parsed: answer() }));
    await setSetting("ai", { ...DEFAULT_SETTINGS.ai, dailyCapUsd: 20 });
    const run = () => runJob(ODDS_JOB, [ODDS_JOB], oddsJob, 230_000);
    await run();
    // Before 8 AM ET the job waits; either way nothing may be asked twice.
    const n = etHour() < ODDS_RULES.afterHourET ? 0 : 6;
    expect(seen).toHaveLength(n);
    await run();
    expect(seen).toHaveLength(n);
    expect(await loadOdds()).toHaveLength(n);
    await wipe();
    await seed(recs);
    await setSetting("ai", { ...DEFAULT_SETTINGS.ai, oddsShare: 0 });
    await run();
    expect(seen).toHaveLength(n);
  });
});

describe("the AI client with web search", () => {
  it("adds searches to the cost and splits the cap three ways", () => {
    const u = { input: 1000, output: 0, cacheRead: 0, cacheWrite: 0 };
    expect(costUsd("claude-opus-5-6", { ...u, webSearches: 3 }) - costUsd("claude-opus-5-6", u)).toBeCloseTo(0.03, 9);
    const ai = { dailyCapUsd: 20, newsShare: 0.2, oddsShare: 0.2 };
    expect([groupCapUsd("odds", ai), groupCapUsd("news", ai), groupCapUsd("matching", ai)].map((x) => Math.round(x * 100) / 100)).toEqual([4, 4, 12]);
    expect(groupCapUsd("odds", { ...ai, newsShare: 1 })).toBe(0);
  });

  it("reads the answer from the last text block", () => {
    const good = JSON.stringify(answer(12.5));
    expect(parseLastText(OddsSchema, [{ type: "text", text: "Let me look." }, { type: "server_tool_use" }, { type: "text", text: good }])?.chance_yes_percent).toBe(12.5);
    expect(parseLastText(OddsSchema, [{ type: "text", text: good }, { type: "text", text: "not json" }])).toBeNull();
    expect(parseLastText(OddsSchema, [])).toBeNull();
  });

  const req = { model: "claude-opus-5-6", system: "s", user: "u", schema: z.object({ a: z.number() }), maxTokens: 100, effort: "medium" as const, timeoutMs: 60_000, useFallbacks: false };
  const search = { maxUses: 3, blockedDomains: ["kalshi.com"] };
  const msg = (stop: string, text: string) => ({
    model: "claude-opus-5-6", stop_reason: stop, content: [{ type: "text", text }],
    usage: { input_tokens: 100, output_tokens: 10, server_tool_use: { web_search_requests: 1 } },
  });
  it("carries on a paused turn with the reply sent back as it came, and adds up the use", async () => {
    const sent: { messages: unknown[]; tools: unknown[] }[] = [];
    const replies = [msg("pause_turn", "looking"), msg("end_turn", '{"a":1}')];
    const client = { messages: { create: async (b: { messages: unknown[]; tools: unknown[] }) => (sent.push({ ...b, messages: [...b.messages] }), replies.shift()) } } as unknown as Pick<Anthropic, "messages">;
    const r = await withWebSearch(client, req, search);
    expect(r).toMatchObject({ parsed: { a: 1 }, usage: { input: 200, output: 20, webSearches: 2 } });
    expect(sent[1]!.messages).toEqual([{ role: "user", content: "u" }, { role: "assistant", content: [{ type: "text", text: "looking" }] }]);
    expect(sent[0]!.tools).toEqual([expect.objectContaining({ type: "web_search_20260318", max_uses: 3, blocked_domains: ["kalshi.com"], allowed_callers: ["direct"] })]);
  });

  it("counts the full amount set aside when a search call fails without a reply", async () => {
    fakeAi(() => new Error("Request timed out."));
    const r = await aiStructured({ purpose: "odds.forecast", budget: "odds", ...req, webSearch: search, reserveUsd: 0.6 });
    expect(r).toMatchObject({ ok: false, kind: "error", costUsd: 0.6 });
    expect(await spentOn(undefined, "odds.")).toBeCloseTo(0.6, 6);
  });
});

describe("scoring", () => {
  const now = new Date("2027-02-01T00:00:00Z");
  const row = (id: number, over: Partial<OddsRow> = {}): OddsRow => ({
    id, madeAt: new Date("2027-01-01T15:00:00Z"), venue: "kalshi", marketId: `m${id}`, title: "t", subtitle: null, category: "politics",
    closeTime: new Date(Date.UTC(2027, 0, 5 + (id % 10))), yesBid: 0.49, yesAsk: 0.51, marketProbYes: 0.5, ourProbYes: 0.8, confidence: "medium",
    sawMarketOdds: false, why: "", searches: 1, whatIf: { side: "yes", contracts: 100, avgPrice: 0.51, cost: 51, fee: 2, edge: 0.27 },
    noBetBecause: null, aiModel: "m", version: ODDS_VERSION, costUsd: 0.2, outcome: "yes", ...over,
  });

  it("counts a forecast only after its close time, even when the market settled early", () => {
    const early = row(1, { closeTime: new Date("2027-02-05T00:00:00Z") });
    expect(oddsStatus(early, now)).toBe("waiting to close");
    expect(oddsStatus(early, new Date("2027-02-06T00:00:00Z"))).toBe("scored");
    expect(oddsStatus(row(2, { outcome: null }), now)).toBe("waiting for a result");
    expect(oddsStatus(row(3, { outcome: "void" }), now)).toBe("not scored");
    expect(scoreOdds([early, row(2, { outcome: null }), row(3, { outcome: "void" })], now)).toMatchObject({ scored: 0, gain: null, bets: 0 });
  });

  it("scores the AI, the market and the blend, and the what-if bets after fees", () => {
    const l = scoreOdds([row(1), row(2, { outcome: "no" })], now);
    expect(l.brierAi).toBeCloseTo((0.04 + 0.64) / 2, 9);
    expect(l.brierMarket).toBeCloseTo(0.25, 9);
    expect(l.brierBlend).toBeCloseTo((0.35 ** 2 + 0.65 ** 2) / 2, 9);
    expect(l).toMatchObject({ bets: 2, won: 1, staked: 106, fees: 4 });
    expect(l.pnl).toBeCloseTo(47 - 53, 9);
    expect(whatIfPnl({ side: "no", contracts: 10, avgPrice: 0.4, cost: 4, fee: 0.2, edge: 0.1 }, "no")).toBeCloseTo(5.8, 9);
  });

  it("gives no verdict before 200 are scored, and a clear one after", () => {
    const good = (n: number) => Array.from({ length: n }, (_, i) => row(i, { outcome: i % 7 === 0 ? "no" : "yes" }));
    expect(oddsVerdict(scoreOdds(good(199), now))).toMatch(/Too early to say: 199/);
    expect(oddsVerdict(scoreOdds(good(200), now))).toMatch(/beat the market's price, and/);
    expect(oddsVerdict(scoreOdds(good(200).map((r) => ({ ...r, outcome: r.outcome === "yes" ? "no" : "yes" })), now))).toMatch(/market's price beat/);
    expect(oddsVerdict(scoreOdds(good(200).map((r) => ({ ...r, ourProbYes: 0.5 })), now))).toMatch(/No clear difference/);
    // All on one closing day: the swing between days cannot be judged, so no verdict.
    expect(oddsVerdict(scoreOdds(good(200).map((r) => ({ ...r, closeTime: new Date("2027-01-05T00:00:00Z") })), now))).toMatch(/Too early/);
  });

  it("widens the range when results move together, and never mixes versions", () => {
    const pts = Array.from({ length: 100 }, (_, i) => ({ v: i < 50 ? 1 : 0, day: String(Math.floor(i / 25)) }));
    const a = groupedInterval(pts.map((p, i) => ({ v: p.v, group: String(i) })), "x")!;
    const b = groupedInterval(pts.map((p) => ({ v: p.v, group: p.day })), "x")!;
    expect(b[1] - b[0]).toBeGreaterThan(a[1] - a[0]);
    expect(groupedInterval(pts.map((p) => ({ v: p.v, group: "one" })), "x")).toBeNull();
    const s = summarizeOdds([row(1), row(2, { version: "odds.v0#old" })], now);
    expect(s).toMatchObject({ total: 1, otherVersions: 1, all: { scored: 1 } });
  });

  it("reads the venue's result from the database", async () => {
    await seed([market("a")]);
    books();
    fakeAi(() => ({ parsed: answer(60) }));
    await ask([cand("a")]);
    await saveResolution({ venue: "polyus", marketId: "a", outcome: "yes", settlementValue: 1, resolvedAt: null, source: "test", venueStatus: null, raw: {} });
    const rows = await loadOdds();
    expect(summarizeOdds(rows).all.scored).toBe(0);
    expect(summarizeOdds(rows, hours(80)).all).toMatchObject({ scored: 1, bets: 1, won: 1 });
  });
});

describe("the odds rules", () => {
  it("bets only with enough edge after fees, on either side", () => {
    const terms = polyusFeeTerms(0.11);
    expect(whatIfBet(0.44, snap("x", 0.4, 0.42), terms).bet).toBeNull();
    expect(whatIfBet(0.44, snap("x", 0.4, 0.42), terms).why).toBeTruthy();
    expect(whatIfBet(0.2, snap("x", 0.4, 0.42), terms).bet).toMatchObject({ side: "no" });
  });

  it("tells the AI the time and the rules, and does not change the version stamped on calls", () => {
    const t = oddsText({ title: "T", subtitle: null, rulesPrimary: "R".repeat(9000), rulesSecondary: null, closeTime: new Date("2027-01-02T17:00:00Z") }, new Date("2026-12-30T14:00:00Z"));
    expect(t).toContain("It is now Dec 30, 2026, 9:00 AM EST.");
    expect(t).toContain("[cut]");
    expect(JSON.stringify(rulesManifest())).not.toContain("odds.v1");
  });
});
