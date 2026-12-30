import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

// The gap desk end to end against a real Postgres, with a stand-in for the AI
// model (no network, no spend).
process.env.DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? "postgres://predict:predict@localhost:5432/predict_test";

const { closePool, ensureMigrated, getPool, q, resetForTests } = await import("@/lib/db");
const { saveCatalogue } = await import("@/lib/store");
const { DEFAULT_SETTINGS, setSetting } = await import("@/lib/settings");
const { AI_PRICES, aiStructured, costUsd, setAiBackendForTests, spentOn, worstCaseCost } = await import("@/lib/ai");
const { buildLedger } = await import("@/lib/ledger");
const { findCandidates, findCandidatesInTurns, tokenize, CANDIDATE_RULES } = await import("@/desks/gap/candidates");
const { FINAL_PROMPT_VERSION, FINAL_SYSTEM, FinalSchema, TRIAGE_PROMPT_VERSION, TriageSchema, differencesText, finalUserText, gateFinal, triageUserText } =
  await import("@/desks/gap/prompts");
const { activePairs, finalQueue, listPairs, queueCounts, refreshCandidates, runFinal, runTriage } = await import("@/desks/gap/pairs");
const { PAIR_RULES, quotedRoom } = await import("@/desks/gap/rules");
const { canInherit, labelsAgree, maskWith, normaliseLabel, sameWording } = await import("@/desks/gap/family");
import type { FamilyMarket } from "@/desks/gap/family";
const { saveSnapshots } = await import("@/lib/store");
const { assessPair, eventOverrideAt, writeGapCalls } = await import("@/desks/gap/scan");
const { pairsJob } = await import("@/jobs/gap");
const { runJob } = await import("@/jobs/runner");
const { healthView } = await import("@/lib/health");
const { kalshiFeeTerms, polyusFeeTerms } = await import("@/rules/fees");
const { rulesManifest } = await import("@/rules/version");
import type { AiBackend, StructuredRequest, StructuredResponse } from "@/lib/ai";
import type { FinalAnswer } from "@/desks/gap/prompts";
import type { PairRow } from "@/desks/gap/pairs";
import type { CatalogueRecord, Snapshot } from "@/venues/types";

beforeAll(async () => {
  await resetForTests();
  await ensureMigrated();
});
beforeEach(async () => {
  await getPool().query(
    `TRUNCATE call_notes, calls, rule_versions, pair_decisions, pair_queue, ai_usage, event_fee_changes, snapshot_passes,
       settings, settings_log, source_health, source_events, job_state, job_runs, markets, market_versions,
       price_snapshots, resolutions, series_versions RESTART IDENTITY CASCADE`,
  );
  setAiBackendForTests(null);
});
afterAll(async () => {
  setAiBackendForTests(null);
  await closePool();
});

const policy = DEFAULT_SETTINGS.mi_policy;
const inDays = (d: number) => new Date(Date.now() + d * 86_400_000).toISOString();

function market(
  venue: "kalshi" | "polyus",
  marketId: string,
  title: string,
  subtitle: string | null,
  rules: string,
  closeTime = inDays(30),
): CatalogueRecord {
  return {
    venue, marketId, eventId: venue === "kalshi" ? `EV-${marketId}` : null, seriesId: venue === "kalshi" ? "SER" : null,
    title, subtitle, rulesPrimary: rules, rulesSecondary: null, settlementSources: null, contractTermsUrl: null,
    venueCategory: venue === "kalshi" ? "Economics" : "finance", openTime: null, closeTime, expectedResolveTime: closeTime,
    latestResolveTime: null, status: venue === "kalshi" ? "active" : "MARKET_STATUS_OPEN",
    feeSchedule: venue === "kalshi"
      ? { model: "quadratic", venueFeeType: "quadratic", coefficient: null, multiplier: 1, source: "test" }
      : { model: "quadratic", venueFeeType: "theta", coefficient: 0.11, multiplier: null, source: "test" },
    url: null, raw: {},
  };
}

// A tiny catalogue has no rare-word statistics to lean on, so the test titles are worded alike.
const K_FED = market("kalshi", "KXFED-27DEC-T5.25", "Fed funds rate above 5.25% at the end of 2027?", "Above 5.25%", "If the upper bound of the federal funds target range is above 5.25% after the December 8, 2027 FOMC meeting, the market resolves to Yes.");
const K_FED_OTHER = market("kalshi", "KXFED-27DEC-T4.75", "Fed funds rate above 4.75% at the end of 2027?", "Above 4.75%", "If the upper bound is above 4.75% after the December 8, 2027 FOMC meeting, resolves to Yes.");
const K_UNRELATED = market("kalshi", "KXMARS-99", "Will Elon Musk visit Mars before Aug 1, 2099?", "Mars", "If Elon Musk visits Mars, resolves to Yes.");
const P_FED = market("polyus", "fed-2027-525", "Fed Funds Rate at the End of 2027?: 5.25% Or Above", null, "Resolves Yes if the upper bound of the federal funds target range is 5.25% or above after the final FOMC meeting of 2027.");
const P_RT = market("polyus", "rt-avengers-95", "Avengers: Doomsday Rotten Tomatoes Score?: 95+", null, "Resolves Yes if the Tomatometer score is 95 or higher.");
const K_RT = market("kalshi", "KXRT-AVENGERS-95", "Avengers: Doomsday Rotten Tomatoes score?", "Above 95", "If the Tomatometer score is above 95, resolves to Yes.");
const P_GTA = market("polyus", "gta-70m", "GTA VI units sold by March 31, 2027?: At least 70M", null, "Resolves Yes if at least 70 million units are reported sold by March 31, 2027.");
const K_GTA = market("kalshi", "KXGTA-60", "GTA VI units sold by March 31, 2027?", "At least 60 million", "If at least 60 million units are reported sold by March 31, 2027, resolves to Yes.");

// ---- the AI stand-in ----
type Script = (req: StructuredRequest<unknown>) => Partial<StructuredResponse<unknown>> | Error;
function fakeAi(script: Script) {
  const seen: StructuredRequest<unknown>[] = [];
  const backend: AiBackend = {
    async structured<T>(req: StructuredRequest<T>): Promise<StructuredResponse<T>> {
      seen.push(req as StructuredRequest<unknown>);
      const r = script(req as StructuredRequest<unknown>);
      if (r instanceof Error) throw r;
      return {
        parsed: null,
        modelServed: req.model,
        stopReason: "end_turn",
        usage: { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0 },
        ...r,
      } as StructuredResponse<T>;
    },
  };
  setAiBackendForTests(backend);
  return seen;
}
const finalAnswer = (over: Partial<FinalAnswer> = {}): FinalAnswer => ({
  same_outcome: true, same_outcome_why: "Both pay when the rate is above the same level.",
  same_source_and_rules: true, same_source_and_rules_why: "Both settle on the Fed's announced target range.",
  same_deadline: true, same_deadline_why: "Both settle on the December 2027 meeting.",
  polarity: "same", differences: [], verdict: "match",
  summary: "Both ask whether the Fed's upper bound is above the same level after the same meeting.", ...over,
});
const isTriage = (req: StructuredRequest<unknown>) => req.system.includes("first pass");

describe("finding candidates (no AI)", () => {
  it("normalises numbers, months and plurals so the same thing reads the same", () => {
    expect(tokenize("Above $100,000 by Dec 31?")).toEqual(expect.arrayContaining(["100000", "december", "31"]));
    expect(tokenize("100k")).toEqual(["100000"]);
    expect(tokenize("1.5M units")).toEqual(expect.arrayContaining(["1500000", "unit"]));
    expect(tokenize("5.25% or above")).toEqual(["5.25"]);
    expect(tokenize("Will the rates be")).toEqual(["rate"]);
  });

  it("pairs each Polymarket US market with the Kalshi markets that read most alike", () => {
    const doc = (m: CatalogueRecord) => ({ id: m.marketId, text: `${m.title} ${m.subtitle ?? ""}`, closeTime: new Date(m.closeTime!) });
    const c = findCandidates([doc(P_FED), doc(P_RT)], [doc(K_FED), doc(K_FED_OTHER), doc(K_UNRELATED), doc(K_RT)]);
    const forFed = c.filter((x) => x.polyusId === P_FED.marketId);
    expect(forFed[0]!.kalshiId).toBe(K_FED.marketId); // the 5.25 strike outranks the 4.75 one
    expect(forFed[0]!.shared).toContain("5.25");
    expect(c.find((x) => x.polyusId === P_RT.marketId)!.kalshiId).toBe(K_RT.marketId);
    expect(c.some((x) => x.kalshiId === K_UNRELATED.marketId)).toBe(false);
    expect(c.every((x) => x.score >= CANDIDATE_RULES.minScore)).toBe(true);
  });

  it("finds the same pairs when it takes turns with other work, and lets that work through", async () => {
    const words = ["senate", "rate", "bitcoin", "rain", "gold", "oscar", "gdp", "storm", "jobless", "tesla"];
    const docs = (n: number, tag: string) =>
      Array.from({ length: n }, (_, i) => ({ id: `${tag}${i}`, text: `${words[i % 10]} ${words[(i * 7) % 9]} above ${i % 400} place${i % 37}`, closeTime: i % 5 === 0 ? null : new Date(inDays(i % 90)) }));
    const [p, k] = [docs(1500, "p"), docs(6000, "k")];
    const once = findCandidates(p, k);
    expect(once.length).toBeGreaterThan(100);
    let others = 0;
    const timer = setInterval(() => (others += 1), 1);
    const inTurns = await findCandidatesInTurns(p, k, CANDIDATE_RULES, 5);
    clearInterval(timer);
    expect(inTurns).toEqual(once);
    expect(others).toBeGreaterThan(2);
  });

  it("does not pair markets whose close times are far apart", () => {
    const a = { id: "p", text: "Fed funds rate above 5.25 december 2027", closeTime: new Date(inDays(30)) };
    const b = { id: "k", text: "Fed funds rate above 5.25 december 2027", closeTime: new Date(inDays(200)) };
    expect(findCandidates([a], [b])).toHaveLength(0);
    expect(findCandidates([a], [{ ...b, closeTime: new Date(inDays(40)) }])).toHaveLength(1);
  });
});

describe("the match gate", () => {
  it("accepts a match only when all three checks pass and the polarity is clear", () => {
    expect(gateFinal(finalAnswer())).toEqual({ verdict: "match", polarity: "same", gateNote: null });
    expect(gateFinal(finalAnswer({ polarity: "inverted" })).polarity).toBe("inverted");
    for (const bad of [{ same_outcome: false }, { same_source_and_rules: false }, { same_deadline: false }, { polarity: "unclear" as const }]) {
      const g = gateFinal(finalAnswer(bad));
      expect(g.verdict).toBe("near_miss");
      expect(g.gateNote).toMatch(/kept as a near-miss/);
    }
    expect(gateFinal(finalAnswer({ verdict: "different" })).verdict).toBe("different");
  });

  it("one rule: any case where the two could settle differently, a tie included, makes a near-miss", () => {
    // The Iowa caucus case: every check passes, but Polymarket US splits the payout
    // on an exact tie and Kalshi's rules say nothing about ties.
    const tie = finalAnswer({
      differences: ["On an exact tie for most votes, Polymarket US splits the $1 payout among the tied candidates; Kalshi's rules do not say how a tie pays."],
    });
    const g = gateFinal(tie);
    expect(g.verdict).toBe("near_miss");
    expect(g.polarity).toBeNull();
    expect(g.gateNote).toMatch(/1 case where the two could settle differently/);
    expect(g.gateNote).toMatch(/exact tie/);
    expect(differencesText(tie)).toBe("1. On an exact tie for most votes, Polymarket US splits the $1 payout among the tied candidates; Kalshi's rules do not say how a tie pays.");
    expect(differencesText(finalAnswer())).toBe("None found.");
    // Blank entries do not count as differences.
    expect(gateFinal(finalAnswer({ differences: ["  "] })).verdict).toBe("match");
  });

  it("the careful-check prompt states the one rule, ties included", () => {
    expect(FINAL_SYSTEM).toMatch(/settle identically in every possible case, ties and edge cases included/);
    expect(FINAL_SYSTEM).toMatch(/exact tie/);
    expect(FINAL_PROMPT_VERSION).toMatch(/^gap\.final\.v3#/);
  });

  it("the database refuses a match that failed a check, whatever the code does", async () => {
    await saveCatalogue([K_FED, P_FED], policy);
    const ins = (sameDeadline: boolean) =>
      getPool().query(
        `INSERT INTO pair_decisions (kalshi_market_id, polyus_market_id, kalshi_version_id, polyus_version_id, kalshi_text_hash,
           polyus_text_hash, stage, verdict, polarity, same_outcome, same_rules, same_deadline, summary, ai_model, prompt_version, rules_version)
         SELECT $1, $2, k.latest_version_id, p.latest_version_id, 'h', 'h', 'final', 'match', 'same', true, true, $3, 's', 'm', 'p', 'r'
         FROM markets k, markets p WHERE k.market_id = $1 AND p.market_id = $2`,
        [K_FED.marketId, P_FED.marketId, sameDeadline],
      );
    await expect(ins(false)).rejects.toThrow(/pair_match_needs_all_checks/);
    await expect(ins(true)).resolves.toBeDefined();
  });

  it("puts the prompts and their answer shapes into the rules version", () => {
    const m = rulesManifest();
    expect(Object.keys(m.prompts)).toEqual(expect.arrayContaining(["gap.triage", "gap.final"]));
    expect(TRIAGE_PROMPT_VERSION).toMatch(/^gap\.triage\.v1#[0-9a-f]{8}$/);
    expect(FINAL_PROMPT_VERSION).toMatch(/^gap\.final\.v3#[0-9a-f]{8}$/);
    expect(TriageSchema.safeParse({ candidates: [{ number: 1, verdict: "plausible", reason: "x" }] }).success).toBe(true);
    expect(FinalSchema.safeParse(finalAnswer()).success).toBe(true);
  });

  it("shows the model each market's rules word for word", () => {
    const text = (m: CatalogueRecord) => ({
      venue: m.venue, marketId: m.marketId, title: m.title, subtitle: m.subtitle, rulesPrimary: m.rulesPrimary, rulesSecondary: null,
      settlementSources: [{ name: "Federal Reserve", url: "https://www.federalreserve.gov" }], openTime: null, closeTime: m.closeTime,
      expectedResolveTime: m.closeTime, latestResolveTime: null,
    });
    const final = finalUserText(text(K_FED), text(P_FED));
    expect(final).toContain(K_FED.rulesPrimary!);
    expect(final).toContain(P_FED.rulesPrimary!);
    expect(final).toContain("Federal Reserve (https://www.federalreserve.gov)");
    const triage = triageUserText(text(P_FED), [text(K_FED), text(K_FED_OTHER)]);
    expect(triage).toContain("[1] Title: Fed funds rate above 5.25%");
    expect(triage).toContain("[2] Title:");
  });
});

describe("AI calls and the daily spend cap", () => {
  const call = { purpose: "test", model: "claude-haiku-5-5", system: "s", user: "u", schema: TriageSchema, maxTokens: 1000, effort: "low" as const, timeoutMs: 1000 };

  it("costs each call from its token counts and logs it", async () => {
    expect(costUsd("claude-opus-5-5", { input: 1_000_000, output: 1_000_000, cacheRead: 0, cacheWrite: 0 })).toBeCloseTo(24, 9);
    expect(costUsd("claude-haiku-5-5", { input: 2000, output: 400, cacheRead: 0, cacheWrite: 0 })).toBeCloseTo(0.0004, 9);
    expect(costUsd("some-new-model", { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 })).toBe(AI_PRICES.unknownModel.input);
    expect(worstCaseCost("claude-opus-5-5", 9000, 8000)).toBeCloseTo((3000 * 4 + 8000 * 20) / 1e6, 9);

    fakeAi(() => ({ parsed: { candidates: [] } }));
    const r = await aiStructured(call);
    expect(r.ok).toBe(true);
    expect(r.costUsd).toBeCloseTo((1000 * 0.1 + 200 * 0.5) / 1e6, 9);
    expect(await spentOn()).toBeCloseTo(r.costUsd, 9);
    const rows = await q<{ outcome: string; purpose: string }>("SELECT outcome, purpose FROM ai_usage");
    expect(rows).toEqual([{ outcome: "ok", purpose: "test" }]);
  });

  it("does nothing without a key, and says so", async () => {
    const seen = fakeAi(() => ({ parsed: { candidates: [] } }));
    setAiBackendForTests({ structured: async () => { throw new Error("must not be called"); } }, false);
    const r = await aiStructured(call);
    expect(r).toMatchObject({ ok: false, kind: "no key" });
    expect(seen).toHaveLength(0);
    expect(await q("SELECT 1 FROM ai_usage")).toHaveLength(0);
  });

  it("stops at the daily cap before spending, and starts again the next day", async () => {
    // The cap check asks: would the worst case of this next call still fit today?
    await setSetting("ai", { ...DEFAULT_SETTINGS.ai, dailyCapUsd: 0.0082 });
    const seen = fakeAi(() => ({ parsed: { candidates: [] }, usage: { input: 40_000, output: 8000, cacheRead: 0, cacheWrite: 0 } }));
    expect((await aiStructured(call)).ok).toBe(true); // costs $0.008; the next call could cost up to $0.0005 more
    const second = await aiStructured(call);
    expect(second).toMatchObject({ ok: false, kind: "cap reached" });
    expect(second.ok === false && second.message).toMatch(/midnight ET/);
    expect(seen).toHaveLength(1); // the second call never reached the model
    // Spend logged on another day does not count against today.
    await getPool().query("INSERT INTO ai_usage (et_day, purpose, model_requested, cost_usd, outcome) VALUES ('2020-01-01', 'old', 'm', 99, 'ok')");
    expect(await spentOn()).toBeCloseTo(0.008, 9);
  });

  it("logs a refusal, a cut-off answer and an error, each with its cost", async () => {
    fakeAi(() => ({ stopReason: "refusal" }));
    expect(await aiStructured(call)).toMatchObject({ ok: false, kind: "refused" });
    fakeAi(() => ({ stopReason: "max_tokens", parsed: null }));
    expect(await aiStructured(call)).toMatchObject({ ok: false, kind: "no usable answer" });
    fakeAi(() => new Error("socket hang up"));
    expect(await aiStructured(call)).toMatchObject({ ok: false, kind: "error", costUsd: 0 });
    const rows = await q<{ outcome: string }>("SELECT outcome FROM ai_usage ORDER BY id");
    expect(rows.map((r) => r.outcome)).toEqual(["refused", "no usable answer", "error"]);
  });
});

describe("from candidate to confirmed pair", () => {
  const seed = () => saveCatalogue([K_FED, K_FED_OTHER, K_UNRELATED, P_FED, K_RT, P_RT], policy);

  it("queues candidates, rules out near-misses with a reason, and confirms a match with all three reasons", async () => {
    await seed();
    await saveCatalogue([K_GTA, P_GTA], policy);
    const c = await refreshCandidates();
    expect(c.queued).toBe(3);
    expect((await queueCounts()).triage).toBe(3);

    const seen = fakeAi((req) => {
      if (isTriage(req)) {
        // The cheap first pass throws out the GTA pair (60 million against 70 million) and passes the rest on.
        const n = (req.user.match(/^\[\d+\]/gm) ?? []).length;
        const gta = req.user.includes("GTA VI");
        return { parsed: { candidates: Array.from({ length: n }, (_, i) => ({ number: i + 1, verdict: gta ? "near_miss" : "plausible", reason: gta ? "Different threshold." : "Same level and meeting." })) } };
      }
      // The careful check: the Fed pair matches; the Rotten Tomatoes pair differs at exactly 95.
      if (req.user.includes("Rotten Tomatoes")) {
        return { parsed: finalAnswer({ same_outcome: false, same_outcome_why: "One pays at exactly 95 and the other does not.", verdict: "near_miss", summary: "The thresholds differ at exactly 95." }) };
      }
      return { parsed: finalAnswer() };
    });

    const triage = await runTriage(() => true);
    expect(triage).toMatchObject({ asked: 3, passedOn: 2, decided: 1, nearMisses: 1 });
    const final = await runFinal(() => true);
    expect(final).toMatchObject({ decided: 2, matches: 1, nearMisses: 1 });
    expect(await queueCounts()).toEqual({ triage: 0, final: 0, failing: 0 });
    // The strong model was asked with the fallback switched on; the cheap one was not.
    expect(seen.filter((r) => !isTriage(r)).every((r) => r.useFallbacks)).toBe(true);
    expect(seen.filter(isTriage).every((r) => !r.useFallbacks)).toBe(true);

    const pairs = await activePairs();
    expect(pairs).toHaveLength(1);
    expect(pairs[0]).toMatchObject({
      kalshiMarketId: K_FED.marketId, polyusMarketId: P_FED.marketId, verdict: "match", polarity: "same", stage: "final",
      sameOutcome: true, sameRules: true, sameDeadline: true, promptVersion: FINAL_PROMPT_VERSION, current: true,
    });
    expect(pairs[0]!.sameOutcomeWhy).toMatch(/same level/);
    const near = await listPairs("near_miss");
    expect(near.map((n) => n.summary)).toEqual(expect.arrayContaining(["The thresholds differ at exactly 95.", "Different threshold."]));
    expect(near.find((n) => n.stage === "triage")!.promptVersion).toBe(TRIAGE_PROMPT_VERSION);
    // Both sides of the confirmed pair are now watched.
    const watched = await q<{ market_id: string }>("SELECT market_id FROM markets WHERE watch_reason = 'pair' ORDER BY 1");
    expect(watched.map((w) => w.market_id)).toEqual([K_FED.marketId, P_FED.marketId].sort());
    // A decided pair is not asked about again while its text is unchanged.
    const again = await refreshCandidates();
    expect(again.queued).toBe(0);
    expect(again.alreadyDecided).toBeGreaterThanOrEqual(2);
  });

  it("checks a pair again when either market's rules change, and stops acting on it meanwhile", async () => {
    await seed();
    await refreshCandidates();
    fakeAi((req) => (isTriage(req) ? { parsed: { candidates: [{ number: 1, verdict: "plausible", reason: "ok" }] } } : { parsed: finalAnswer() }));
    await runTriage(() => true);
    await runFinal(() => true);
    expect((await activePairs()).map((p) => p.kalshiMarketId)).toContain(K_FED.marketId);

    await saveCatalogue([{ ...K_FED, rulesPrimary: `${K_FED.rulesPrimary} If the meeting is cancelled, the market resolves to No.` }], policy);
    expect((await activePairs()).map((p) => p.kalshiMarketId)).not.toContain(K_FED.marketId);
    const c = await refreshCandidates();
    expect(c.queued).toBeGreaterThanOrEqual(1);
    const [row] = await q<{ stage: string }>("SELECT stage FROM pair_queue WHERE kalshi_market_id = $1", [K_FED.marketId]);
    expect(row?.stage).toBe("triage");
  });

  it("keeps work waiting at the spend cap instead of dropping it", async () => {
    await seed();
    await refreshCandidates();
    const before = await queueCounts();
    await setSetting("ai", { ...DEFAULT_SETTINGS.ai, dailyCapUsd: 0 });
    const seen = fakeAi(() => ({ parsed: { candidates: [] } }));
    const t = await runTriage(() => true);
    expect(t.stopped).toBe("cap reached");
    expect(seen).toHaveLength(0);
    expect(await queueCounts()).toEqual(before);
  });

  it("without a key the job still queues candidates, and Source Health says what is missing", async () => {
    await seed();
    setAiBackendForTests({ structured: async () => { throw new Error("must not be called"); } }, false);
    const r = await runJob("gap.matching", ["gap.matching"], pairsJob, 20_000);
    expect(r.note).toMatch(/ANTHROPIC_API_KEY is not set/);
    expect((await queueCounts()).triage).toBeGreaterThanOrEqual(2);
    const h = (await healthView()).find((x) => x.source === "gap.matching")!;
    expect(h.status).toBe("failing");
    expect(h.last_error).toMatch(/Anthropic key/);
  });

  it("a failed check stays queued with its error and is retried later", async () => {
    await seed();
    await refreshCandidates();
    fakeAi((req) => (isTriage(req) ? { parsed: { candidates: [{ number: 1, verdict: "plausible", reason: "ok" }] } } : new Error("upstream timeout")));
    await runTriage(() => true);
    const f = await runFinal(() => true);
    expect(f.errors).toBeGreaterThanOrEqual(1);
    const rows = await q<{ attempts: number; last_error: string }>("SELECT attempts, last_error FROM pair_queue WHERE stage = 'final'");
    expect(rows.length).toBeGreaterThanOrEqual(1);
    expect(rows.every((r) => r.attempts === 1 && /upstream timeout/.test(r.last_error))).toBe(true);
    // Not retried straight away.
    fakeAi(() => ({ parsed: finalAnswer() }));
    expect((await runFinal(() => true)).asked).toBe(0);
  });
});

describe("which pairs the careful check is asked about first", () => {
  it("measures the room the quoted prices leave, without knowing which way round the markets line up", () => {
    // Same way round and priced alike: no room. The opposite reading looks like free money and is ignored.
    expect(quotedRoom({ bid: 0.3, ask: 0.32 }, { bid: 0.31, ask: 0.33 })).toBeCloseTo(-0.01, 4);
    // Same way round, Polymarket US bid 8 cents above the Kalshi ask.
    expect(quotedRoom({ bid: 0.3, ask: 0.32 }, { bid: 0.4, ask: 0.42 })).toBeCloseTo(0.08, 4);
    // Opposite ways round and priced alike: no room either.
    expect(quotedRoom({ bid: 0.3, ask: 0.32 }, { bid: 0.68, ask: 0.7 })).toBeCloseTo(-0.02, 4);
    // Opposite ways round with room: both YES sides cost 90 cents together.
    expect(quotedRoom({ bid: 0.3, ask: 0.32 }, { bid: 0.56, ask: 0.58 })).toBeCloseTo(0.1, 4);
    expect(quotedRoom({ bid: null, ask: 0.32 }, { bid: 0.4, ask: 0.42 })).toBeNull();
    expect(rulesManifest().desks.gap.queue.carefulCheckOrder).toBe(PAIR_RULES.carefulCheckOrder);
  });

  it("asks first about the pair with the most room, then the rest, and a failed one last", async () => {
    await saveCatalogue([K_FED, P_FED, K_RT, P_RT, K_GTA, P_GTA], policy);
    await refreshCandidates();
    await getPool().query("UPDATE pair_queue SET stage = 'final'");
    const listSnap = (venue: "kalshi" | "polyus", marketId: string, bid: number, ask: number): Snapshot => ({
      venue, marketId, readAt: new Date(), source: "list", yesBid: bid, yesAsk: ask, noBid: 1 - ask, noAsk: 1 - bid, lastPrice: bid,
      yesBidSize: null, yesAskSize: null, yesBids: null, yesAsks: null, volume: 10, volume24h: 10, openInterest: 1, status: "open",
    });
    await saveSnapshots([
      // Fed pair: priced alike. Rotten Tomatoes pair: 10 cents of room. GTA pair: Kalshi has no quote yet.
      listSnap("kalshi", K_FED.marketId, 0.3, 0.32), listSnap("polyus", P_FED.marketId, 0.31, 0.33),
      listSnap("kalshi", K_RT.marketId, 0.3, 0.32), listSnap("polyus", P_RT.marketId, 0.42, 0.44),
      listSnap("polyus", P_GTA.marketId, 0.5, 0.52),
    ]);
    const order = async () => (await finalQueue()).map((r) => r.kalshi_market_id);
    expect(await order()).toEqual([K_RT.marketId, K_FED.marketId, K_GTA.marketId]);
    expect((await finalQueue())[0]!.room).toBeCloseTo(0.1, 4);
    // A pair whose check has failed before goes behind the ones not yet tried.
    await getPool().query("UPDATE pair_queue SET attempts = 1 WHERE kalshi_market_id = $1", [K_RT.marketId]);
    expect(await order()).toEqual([K_FED.marketId, K_GTA.marketId, K_RT.marketId]);
    // The order changes nothing else: every waiting pair is still checked.
    fakeAi(() => ({ parsed: finalAnswer({ verdict: "near_miss", same_outcome: false }) }));
    expect((await runFinal(() => true)).decided).toBe(3);
    expect((await queueCounts()).final).toBe(0);
  });
});

describe("one careful check for a whole ladder or list", () => {
  const fm = (marketId: string, family: string, label: string, texts: string[], fixed = "2026-12-07|x", openTime: string | null = null): FamilyMarket => ({
    marketId, family, label, texts, openTime, fixed,
  });

  it("reads labels the same way whatever the spelling", () => {
    expect(normaliseLabel("Above $3.4400")).toBe("above 3.44");
    expect(normaliseLabel("Above 3.4400")).toBe("above 3.44");
    expect(normaliseLabel("Above -0.1%")).toBe("above -0.1");
    expect(normaliseLabel("Zohran Mamdani")).toBe("zohran mamdani");
    expect(normaliseLabel("At least 70M")).not.toBe(normaliseLabel("At least 60 million"));
    expect(maskWith("be above $3.44 on Dec 7? Above 3.4400. Not 13.44 or 3.445.", "Above 3.4400")).toBe("be above § on Dec 7? §. Not 13.44 or 3.445.");
    expect(maskWith("more than 1,800,000 people", "At least 1800000")).toBe("more than § people");
  });

  it("accepts siblings only when nothing but the outcome differs", () => {
    const a = fm("K1", "EV", "Above 3.0%", ["Will the unemployment rate (U-3) be above 3.0%?", "Above 3.0%", "If the rate (U-3) is above 3.0%, Yes."]);
    const b = fm("K2", "EV", "Above 3.5%", ["Will the unemployment rate (U-3) be above 3.5%?", "Above 3.5%", "If the rate (U-3) is above 3.5%, Yes."]);
    // The 3 in "U-3" is not mistaken for a difference.
    expect(sameWording(a, b)).toBe(true);
    // A real difference in the rules is.
    expect(sameWording(a, { ...b, texts: [b.texts[0]!, b.texts[1]!, "If the rate (U-6) is above 3.5%, Yes."] })).toBe(false);
    expect(sameWording(a, { ...b, texts: [b.texts[0]!, b.texts[1]!, "If the revised rate (U-3) is above 3.5%, Yes."] })).toBe(false);
    // So is a different deadline or source, another event, or a missing label.
    expect(sameWording(a, { ...b, fixed: "2027-01-08|x" })).toBe(false);
    expect(sameWording(a, { ...b, family: "EV2" })).toBe(false);
    expect(sameWording(a, { ...b, label: "" })).toBe(false);
    // The opening time matters only when the rules lean on it.
    expect(sameWording({ ...a, openTime: "2026-01-01" }, { ...b, openTime: "2026-06-01" })).toBe(true);
    const issued = (m: FamilyMarket, open: string) => ({ ...m, openTime: open, texts: [...m.texts, "Only reports after the market is issued count."] });
    expect(sameWording(issued(a, "2026-01-01"), issued(b, "2026-06-01"))).toBe(false);
    expect(sameWording(issued(a, "2026-01-01"), issued(b, "2026-01-01"))).toBe(true);
  });

  it("needs the outcome to read the same on both venues, for the checked pair and for the sibling", () => {
    const k = (id: string, label: string) => fm(id, "EV", label, [`Gas ${label}?`]);
    const p = (id: string, label: string) => fm(id, "Gas this week", label, [`Gas this week: ${label}`]);
    const parent = { kalshi: k("K1", "Above 3.4400"), polyus: p("P1", "Above $3.4400") };
    expect(labelsAgree(parent.kalshi, parent.polyus)).toBe(true);
    expect(canInherit(parent, { kalshi: k("K2", "Above 3.4600"), polyus: p("P2", "Above $3.4600") })).toBe(true);
    // Mismatched rungs, and a pair with itself, are refused.
    expect(canInherit(parent, { kalshi: k("K2", "Above 3.4600"), polyus: p("P3", "Above $3.4800") })).toBe(false);
    expect(canInherit(parent, parent)).toBe(false);
    // If the checked pair's own labels did not read the same, nothing is taken from it.
    expect(canInherit({ kalshi: k("K1", "Above 95"), polyus: p("P1", "95+") }, { kalshi: k("K2", "Above 96"), polyus: p("P2", "Above 96") })).toBe(false);
  });

  // A three-rung gas-price ladder on both venues, plus one rung worded differently.
  // Rungs of one ladder close at the same instant, as they do on the venues.
  const GAS_CLOSE = inDays(6);
  const kGas = (rung: string, rules?: string): CatalogueRecord => ({
    ...market("kalshi", `KXGAS-26DEC07-${rung}`, `Will average gas prices be above $${rung}?`, `Above ${rung}`,
      rules ?? `If the AAA national average price of regular gas on Dec 7, 2026 is above $${rung}, then the market resolves to Yes.`, GAS_CLOSE),
    eventId: "KXGAS-26DEC07",
  });
  const pGas = (rung: string): CatalogueRecord => ({
    ...market("polyus", `gas-week-2026-12-07-gt${rung.replace(".", "pt")}`, `US Gas Prices This Week: Above $${rung}`, null,
      `Resolves Yes if AAA's national average for regular gas on December 7, 2026 is above $${rung}.`, GAS_CLOSE),
    raw: { question: "US Gas Prices This Week", title: `Above $${rung}` },
  });
  const rungs = ["3.4200", "3.4400", "3.4600"];
  const seedGas = async () => {
    await saveCatalogue([...rungs.map((r) => kGas(r)), ...rungs.map(pGas)], policy);
    await saveCatalogue([kGas("3.4800", "If the EIA weekly price of regular gas is above $3.4800, then the market resolves to Yes."), pGas("3.4800")], policy);
    // Queue each rung against its own counterpart, as the text search would.
    for (const r of [...rungs, "3.4800"]) {
      await getPool().query(
        `INSERT INTO pair_queue (kalshi_market_id, polyus_market_id, kalshi_text_hash, polyus_text_hash, stage, score)
         SELECT k.market_id, p.market_id, md5('x'), md5('x'), 'final', 0.9 FROM markets k, markets p
         WHERE k.market_id = $1 AND p.market_id = $2`,
        [kGas(r).marketId, pGas(r).marketId],
      );
    }
    // Give the queued rows the real text hashes.
    await refreshCandidates();
    await getPool().query(
      `UPDATE pair_queue pq SET stage = 'final',
         kalshi_text_hash = (SELECT md5(concat_ws('|', coalesce(v.title,'-'), coalesce(v.subtitle,'-'), coalesce(v.rules_primary,'-'), coalesce(v.rules_secondary,'-'), coalesce(v.settlement_sources::text,'-'), coalesce(v.close_time::text,'-'), coalesce(v.expected_resolve_time::text,'-'), coalesce(v.latest_resolve_time::text,'-'))) FROM markets m JOIN market_versions v ON v.id = m.latest_version_id WHERE m.venue = 'kalshi' AND m.market_id = pq.kalshi_market_id),
         polyus_text_hash = (SELECT md5(concat_ws('|', coalesce(v.title,'-'), coalesce(v.subtitle,'-'), coalesce(v.rules_primary,'-'), coalesce(v.rules_secondary,'-'), coalesce(v.settlement_sources::text,'-'), coalesce(v.close_time::text,'-'), coalesce(v.expected_resolve_time::text,'-'), coalesce(v.latest_resolve_time::text,'-'))) FROM markets m JOIN market_versions v ON v.id = m.latest_version_id WHERE m.venue = 'polyus' AND m.market_id = pq.polyus_market_id)`,
    );
    await getPool().query("DELETE FROM pair_queue pq WHERE split_part(pq.kalshi_market_id, '-', 3) <> replace(split_part(pq.polyus_market_id, 'gt', 2), 'pt', '.')");
  };

  it("asks the AI once for a ladder and gives the rest the same answer, each with its reason", async () => {
    await seedGas();
    expect((await queueCounts()).final).toBe(4);
    const seen = fakeAi(() => ({ parsed: finalAnswer({ summary: "Both ask whether AAA's national average is above the same price on the same day." }) }));
    const out = await runFinal(() => true);
    // One question for the three rungs that read alike, one for the rung with different rules.
    expect(seen).toHaveLength(2);
    expect(out).toMatchObject({ asked: 2, decided: 4, matches: 4, reused: 2 });
    const pairs = await activePairs();
    expect(pairs).toHaveLength(4);
    const copied = pairs.filter((x) => x.inheritedFrom !== null);
    expect(copied).toHaveLength(2);
    for (const c of copied) {
      const parent = pairs.find((x) => x.decisionId === c.inheritedFrom)!;
      expect(parent.inheritedFrom).toBeNull();
      expect(c.summary).toContain(`match check number ${parent.decisionId}`);
      expect(c.summary).toContain(c.kalshiMarketId.endsWith("3.4200") ? '"Above 3.4200"' : c.kalshiMarketId.endsWith("3.4400") ? '"Above 3.4400"' : '"Above 3.4600"');
      expect(c).toMatchObject({ verdict: "match", polarity: "same", sameOutcome: true, sameRules: true, sameDeadline: true, promptVersion: FINAL_PROMPT_VERSION });
    }
    // The rung with different rules was asked about on its own.
    expect(pairs.find((x) => x.kalshiMarketId.endsWith("3.4800"))!.inheritedFrom).toBeNull();
  });

  it("brings a sibling the first pass ruled out into line with a confirmed match, but only when the wording is the same", async () => {
    await seedGas();
    // The cheap first pass wrongly ruled out the 3.4600 rung earlier.
    const [row] = await q<{ kalshi_market_id: string; polyus_market_id: string; kalshi_text_hash: string; polyus_text_hash: string }>(
      "SELECT * FROM pair_queue WHERE kalshi_market_id LIKE '%3.4600'",
    );
    await getPool().query(
      `INSERT INTO pair_decisions (kalshi_market_id, polyus_market_id, kalshi_version_id, polyus_version_id, kalshi_text_hash,
         polyus_text_hash, stage, verdict, summary, ai_model, prompt_version, rules_version)
       SELECT $1, $2, k.latest_version_id, p.latest_version_id, $3, $4, 'triage', 'near_miss', 'Different source.', 'claude-haiku-5-5', $5, 'x'
       FROM markets k, markets p WHERE k.market_id = $1 AND p.market_id = $2`,
      [row!.kalshi_market_id, row!.polyus_market_id, row!.kalshi_text_hash, row!.polyus_text_hash, TRIAGE_PROMPT_VERSION],
    );
    await getPool().query("DELETE FROM pair_queue WHERE kalshi_market_id LIKE '%3.4600'");
    const seen = fakeAi(() => ({ parsed: finalAnswer() }));
    await runFinal(() => true);
    expect(seen).toHaveLength(2);
    const active = await activePairs();
    expect(active.map((x) => x.kalshiMarketId).sort()).toEqual(["3.4200", "3.4400", "3.4600", "3.4800"].map((r) => `KXGAS-26DEC07-${r}`));
    expect(active.find((x) => x.kalshiMarketId.endsWith("3.4600"))!.inheritedFrom).not.toBeNull();
  });

  it("gives siblings a near-miss too when the checked pair fails, and never copies a copy", async () => {
    await seedGas();
    fakeAi(() => ({ parsed: finalAnswer({ same_deadline: false, same_deadline_why: "Different days.", verdict: "near_miss", summary: "The two use different days." }) }));
    const out = await runFinal(() => true);
    expect(out).toMatchObject({ asked: 2, decided: 4, matches: 0, nearMisses: 4, reused: 2 });
    expect(await activePairs()).toHaveLength(0);
    const near = await listPairs("near_miss");
    expect(near.filter((n) => n.inheritedFrom !== null)).toHaveLength(2);
    // Every copy points at a decision the AI itself made.
    const parents = await q<{ n: string }>(
      "SELECT count(*)::text AS n FROM pair_decisions c JOIN pair_decisions p ON p.id = c.inherited_from WHERE p.inherited_from IS NOT NULL",
    );
    expect(parents[0]!.n).toBe("0");
  });

  it("stops acting on matches made under an earlier careful-check prompt and queues them again", async () => {
    await seedGas();
    fakeAi(() => ({ parsed: finalAnswer() }));
    await runFinal(() => true);
    expect(await activePairs()).toHaveLength(4);
    // Pretend those matches were made under an older prompt (a fresh table, since decisions cannot be edited).
    const old = await q<Record<string, unknown>>("SELECT * FROM pair_decisions ORDER BY id");
    await getPool().query("TRUNCATE pair_decisions RESTART IDENTITY CASCADE");
    for (const d of old) {
      await getPool().query(
        `INSERT INTO pair_decisions (kalshi_market_id, polyus_market_id, kalshi_version_id, polyus_version_id, kalshi_text_hash,
           polyus_text_hash, stage, verdict, polarity, same_outcome, same_rules, same_deadline, summary, ai_model, prompt_version, rules_version)
         VALUES ($1,$2,$3,$4,$5,$6,'final','match','same',true,true,true,'old','claude-opus-5-5','gap.final.v1#00000000','x')`,
        [d.kalshi_market_id, d.polyus_market_id, d.kalshi_version_id, d.polyus_version_id, d.kalshi_text_hash, d.polyus_text_hash],
      );
    }
    expect(await activePairs()).toHaveLength(0);
    expect(await listPairs("match")).toHaveLength(4);
    // The text search finds them again and sends them straight back to the careful check.
    await getPool().query(
      `INSERT INTO pair_queue (kalshi_market_id, polyus_market_id, kalshi_text_hash, polyus_text_hash, stage, score, triage_note)
       SELECT kalshi_market_id, polyus_market_id, kalshi_text_hash, polyus_text_hash, 'final', 0.9, 'checking again' FROM pair_decisions`,
    );
    const seen = fakeAi(() => ({ parsed: finalAnswer() }));
    await runFinal(() => true);
    expect(seen).toHaveLength(2);
    expect(await activePairs()).toHaveLength(4);
  });
});

describe("from confirmed pair to paired calls", () => {
  const K_TERMS = kalshiFeeTerms({ feeType: "quadratic", multiplier: 1 });
  const P_TERMS = polyusFeeTerms(0.11);
  const snap = (venue: "kalshi" | "polyus", marketId: string, readAt: Date, bids: [number, number][], asks: [number, number][]): Snapshot => ({
    venue, marketId, readAt, source: "book", yesBid: bids[0]?.[0] ?? null, yesAsk: asks[0]?.[0] ?? null,
    noBid: asks[0] ? 1 - asks[0][0] : null, noAsk: bids[0] ? 1 - bids[0][0] : null, lastPrice: 0.45, yesBidSize: bids[0]?.[1] ?? null,
    yesAskSize: asks[0]?.[1] ?? null, yesBids: bids, yesAsks: asks, volume: 1000, volume24h: 100, openInterest: 10, status: "open",
  });
  async function confirmedPair(): Promise<PairRow> {
    await saveCatalogue([K_FED, P_FED], policy);
    await refreshCandidates();
    fakeAi((req) => (isTriage(req) ? { parsed: { candidates: [{ number: 1, verdict: "plausible", reason: "ok" }] } } : { parsed: finalAnswer() }));
    await runTriage(() => true);
    await runFinal(() => true);
    return (await activePairs())[0]!;
  }

  it("writes two linked calls on the snapshots it read, and the book holds them as one position", async () => {
    const pair = await confirmedPair();
    const t = new Date();
    const kalshi = snap("kalshi", pair.kalshiMarketId, new Date(t.getTime() - 1500), [[0.38, 200]], [[0.4, 100], [0.46, 100]]);
    const polyus = snap("polyus", pair.polyusMarketId, new Date(t.getTime() - 800), [[0.5, 100], [0.44, 300]], [[0.52, 150]]);
    const quote = { pair, kalshi, polyus, termsK: K_TERMS, termsP: P_TERMS };
    const a = assessPair(quote);
    expect(a.blocked).toBe("");
    expect(a.quoted).toBeCloseTo(0.12, 4);
    expect(a.consensusYesKalshi).toBeCloseTo(0.45, 4);
    const made = await writeGapCalls(quote, a, t);
    expect(made.ids).toHaveLength(2);
    expect(made.repeat).toBe(false);

    const l = await buildLedger();
    expect(l.calls).toHaveLength(2);
    const [k, p] = l.calls;
    expect(k).toMatchObject({ desk: "gap", venue: "kalshi", side: "yes", yesBid: 0.38, yesAsk: 0.4, aiModel: "claude-opus-5-5", promptVersion: FINAL_PROMPT_VERSION });
    expect(p).toMatchObject({ venue: "polyus", side: "no", yesBid: 0.5, yesAsk: 0.52 });
    expect(k!.groupId).toBe(p!.groupId);
    expect(k!.ourProbYes).toBeCloseTo(0.45, 4);
    expect(k!.fillContracts).toBe(p!.fillContracts);
    expect(k!.edgeAfterFees).toBeGreaterThanOrEqual(0.01);
    expect(k!.reasons).toMatch(/same question is priced differently/);
    expect(k!.reasons).not.toMatch(/settle differently/); // a match under the one rule has no listed differences
    expect(k!.reasons).not.toContain("~");
    expect(k!.sources.map((s) => s.title)).toEqual(["Kalshi order book", "Polymarket US order book", `Match check number ${pair.decisionId}`]);
    expect(k!.snapshotReadAt.getTime()).toBe(kalshi.readAt.getTime());
    expect(k!.extra).toMatchObject({ pairDecisionId: pair.decisionId, polarity: "same", otherVenue: "polyus", otherSide: "no" });
    expect(l.positions).toHaveLength(1);
    expect(l.positions[0]!.legs).toHaveLength(2);

    // The same gap seen again five minutes later is a repeat: counted, not scored or traded again.
    const t2 = new Date(t.getTime() + 5 * 60_000);
    const again = await writeGapCalls({ ...quote, kalshi: { ...kalshi, readAt: new Date(t2.getTime() - 900) }, polyus: { ...polyus, readAt: new Date(t2.getTime() - 300) } }, a, t2);
    expect(again.repeat).toBe(true);
    const l2 = await buildLedger();
    expect(l2.calls).toHaveLength(4);
    expect(l2.positions).toHaveLength(1);
    expect(l2.desks[0]).toMatchObject({ desk: "gap", calls: 4, repeats: 2 });
  });

  it("makes no call when fees eat the gap, a book is one-sided, the reads are far apart or a fee is unknown", async () => {
    const pair = await confirmedPair();
    const t = new Date();
    const kalshi = snap("kalshi", pair.kalshiMarketId, t, [[0.38, 200]], [[0.4, 100]]);
    const base = { pair, kalshi, termsK: K_TERMS, termsP: P_TERMS };
    const tight = snap("polyus", pair.polyusMarketId, t, [[0.43, 100]], [[0.45, 100]]);
    expect(assessPair({ ...base, polyus: tight }).blocked).toBe("no spread left after both venues' asks and fees");
    const oneSided = snap("polyus", pair.polyusMarketId, t, [[0.5, 100]], []);
    expect(assessPair({ ...base, polyus: oneSided }).blocked).toBe("one of the two markets has no two-sided price");
    const good = snap("polyus", pair.polyusMarketId, new Date(t.getTime() - 60_000), [[0.5, 100]], [[0.52, 100]]);
    expect(assessPair({ ...base, polyus: good }).blocked).toBe("the two order books were read too far apart");
    const fresh = { ...good, readAt: t };
    expect(assessPair({ ...base, polyus: fresh, termsK: kalshiFeeTerms({ feeType: "flat", multiplier: 1 }) }).blocked).toMatch(/not modelled/);
    expect(assessPair({ ...base, polyus: fresh }).blocked).toBe("");
  });

  it("applies a Kalshi event fee override only from the time it takes effect", async () => {
    const ins = (id: string, type: string | null, mult: number | null, at: string) =>
      getPool().query(
        "INSERT INTO event_fee_changes (venue, change_id, event_id, fee_type_override, fee_multiplier_override, scheduled_at) VALUES ('kalshi',$1,'EV-1',$2,$3,$4)",
        [id, type, mult, at],
      );
    await ins("c1", "quadratic", 2, "2026-12-10T00:00:00Z");
    await ins("c2", null, null, "2026-12-20T00:00:00Z"); // cleared again
    expect(await eventOverrideAt("EV-1", new Date("2026-12-05T00:00:00Z"))).toBeNull();
    expect(await eventOverrideAt("EV-1", new Date("2026-12-15T00:00:00Z"))).toEqual({ feeType: "quadratic", multiplier: 2 });
    expect(await eventOverrideAt("EV-1", new Date("2026-12-25T00:00:00Z"))).toBeNull();
    expect(await eventOverrideAt("EV-OTHER", new Date("2026-12-15T00:00:00Z"))).toBeNull();
    await expect(getPool().query("UPDATE event_fee_changes SET event_id = event_id")).rejects.toThrow(/append-only/);
  });
});
