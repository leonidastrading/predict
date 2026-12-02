import { describe, expect, it } from "vitest";
import type { CallRow } from "@/lib/calls";
import { computeLedger, type ResolutionInfo } from "@/lib/ledger";
import { DEFAULT_SETTINGS, type BookSettings } from "@/lib/settings";
import { kalshiFeeTerms, polyusFeeTerms } from "@/rules/fees";

const K = kalshiFeeTerms({ feeType: "quadratic", multiplier: 1 });
const P = polyusFeeTerms(0.11);
const book: BookSettings = { ...DEFAULT_SETTINGS.book, positionDollars: 100, maxNewPerDay: 10, maxPerRelease: 0 };
const near = (a: number | null, b: number, eps = 1e-6) => expect(Math.abs((a ?? NaN) - b)).toBeLessThan(eps);

let nextId = 1;
function call(over: Partial<CallRow> = {}): CallRow {
  const id = over.id ?? nextId++;
  return {
    id,
    madeAt: new Date("2026-12-01T15:00:00Z"),
    desk: "gap",
    venue: "kalshi",
    marketId: "K-1",
    title: "Will X happen?",
    category: "economics",
    tradableInMi: true,
    side: "yes",
    ourProbYes: 0.45,
    snapshotId: id,
    snapshotReadAt: new Date("2026-12-01T14:59:58Z"),
    yesBid: 0.38,
    yesAsk: 0.4,
    yesMid: 0.39,
    lastPrice: 0.39,
    yesBids: [[0.38, 200]],
    yesAsks: [
      [0.4, 100],
      [0.46, 100],
    ],
    feeTerms: K,
    limitPrice: null,
    fillPossible: true,
    fillLimitedBy: "",
    fillContracts: 100,
    fillAvgPrice: 0.4,
    fillCost: 40,
    fillFee: 1.68,
    fillParts: [{ price: 0.4, qty: 100 }],
    edgeAfterFees: 0.0332,
    reasons: "test",
    sources: [],
    aiModel: null,
    promptVersion: null,
    rulesVersion: "v1",
    exitRule: "hold to resolution",
    repeatOf: null,
    groupId: null,
    extra: {},
    closeTime: null,
    eventId: null,
    currentCloseTime: null,
    ...over,
  };
}

const res = (outcome: ResolutionInfo["outcome"], at = "2026-12-10T17:00:00Z", value: number | null = null): ResolutionInfo => ({
  outcome,
  settlementValue: value ?? (outcome === "yes" ? 1 : outcome === "no" ? 0 : null),
  resolvedAt: new Date(at),
  seenAt: new Date(at),
  source: "venue",
});
const results = (o: Record<string, ResolutionInfo>) => new Map(Object.entries(o));

describe("scoring in the ledger", () => {
  it("scores our probability against the market's price recorded on the call", () => {
    const l = computeLedger([call({ id: 1 })], results({ "kalshi|K-1": res("yes") }), book);
    const c = l.calls[0]!;
    expect(c.score.scored).toBe(true);
    near(c.score.brierOurs, (0.45 - 1) ** 2);
    near(c.score.brierMarket, (0.39 - 1) ** 2);
    expect(c.score.beatMarket).toBe(true);
    near(c.referencePnl, 100 - 40 - 1.68);
    expect(l.desks[0]).toMatchObject({ desk: "gap", calls: 1, scored: 1, waiting: 0 });
    near(l.desks[0]!.brierOurs, 0.3025);
  });

  it("waits for a result, and carries a reason for every call it cannot score", () => {
    const calls = [
      call({ id: 1, marketId: "open" }),
      call({ id: 2, marketId: "nofill", fillPossible: false, fillContracts: 0, fillCost: 0, fillFee: 0, fillParts: [], fillLimitedBy: "no asks shown" }),
      call({ id: 3, marketId: "onesided", yesMid: null, yesBid: null }),
      call({ id: 4, marketId: "disputed" }),
      call({ id: 5, marketId: "scalar" }),
    ];
    const l = computeLedger(
      calls,
      results({ "kalshi|nofill": res("yes"), "kalshi|onesided": res("no"), "kalshi|disputed": res("disputed"), "kalshi|scalar": res("scalar", undefined, 0.3) }),
      book,
    );
    const reason = (id: number) => l.calls.find((c) => c.id === id)!.score.reason;
    expect(reason(1)).toBe("not resolved yet");
    expect(reason(2)).toBe("no fill possible");
    expect(reason(3)).toBe("no two-sided market price at the call");
    expect(reason(4)).toBe("resolution disputed");
    expect(reason(5)).toBe("market did not resolve to yes or no");
    expect(l.desks[0]!.waiting).toBe(1);
    expect(l.desks[0]!.unscored).toEqual({
      "no fill possible": 1,
      "no two-sided market price at the call": 1,
      "resolution disputed": 1,
      "market did not resolve to yes or no": 1,
    });
  });

  it("counts a repeat but scores and trades it once", () => {
    const first = call({ id: 1 });
    const again = call({ id: 2, madeAt: new Date("2026-12-01T15:05:00Z"), repeatOf: 1 });
    const l = computeLedger([first, again], results({ "kalshi|K-1": res("yes") }), book);
    expect(l.calls[0]!.repeats).toBe(1);
    expect(l.calls[1]!.score.reason).toBe("repeat");
    expect(l.calls[1]!.referencePnl).toBeNull();
    expect(l.desks[0]).toMatchObject({ calls: 2, repeats: 1, scored: 1 });
    expect(l.positions).toHaveLength(1);
  });

  it("is not changed by the book settings: settings are not rules", () => {
    const calls = [call({ id: 1 }), call({ id: 2, marketId: "K-2", ourProbYes: 0.3 })];
    const r = results({ "kalshi|K-1": res("yes"), "kalshi|K-2": res("no") });
    const a = computeLedger(calls, r, book);
    const b = computeLedger(calls, r, { ...book, positionDollars: 5, maxNewPerDay: 1, desks: ["nothing"] });
    expect(b.calls.map((c) => c.score)).toEqual(a.calls.map((c) => c.score));
    expect(b.calls.map((c) => c.referencePnl)).toEqual(a.calls.map((c) => c.referencePnl));
    expect(b.positions).toHaveLength(0);
    expect(a.positions).toHaveLength(2);
  });
});

describe("the paper book", () => {
  it("sizes a position from the depth recorded on the call, fee inside the stake", () => {
    const l = computeLedger([call({ id: 1 })], results({}), { ...book, positionDollars: 20 });
    const p = l.positions[0]!;
    expect(p.legs[0]!.contracts).toBe(47); // 47 x 0.40 = 18.80 plus a fee of about 0.79
    expect(p.cost + p.fees).toBeLessThanOrEqual(20);
    expect(p.status).toBe("open");
    expect(l.totals.open).toBe(1);
  });

  it("never buys more than the depth shown at the call", () => {
    const l = computeLedger([call({ id: 1 })], results({}), { ...book, positionDollars: 10_000 });
    expect(l.positions[0]!.legs[0]!.contracts).toBe(200); // 100 at 0.40 and 100 at 0.46 were shown
  });

  it("respects the call's price limit when sizing", () => {
    const l = computeLedger([call({ id: 1, limitPrice: 0.42 })], results({}), { ...book, positionDollars: 10_000 });
    expect(l.positions[0]!.legs[0]!.contracts).toBe(100);
  });

  it("pays out at the published result, after fees", () => {
    const won = computeLedger([call({ id: 1 })], results({ "kalshi|K-1": res("yes") }), book).positions[0]!;
    expect(won.status).toBe("closed");
    near(won.pnl, won.legs[0]!.contracts * 1 - won.cost - won.fees);
    const lost = computeLedger([call({ id: 1 })], results({ "kalshi|K-1": res("no") }), book).positions[0]!;
    near(lost.pnl, -(lost.cost + lost.fees));
  });

  it("applies the daily limit by Eastern Time day", () => {
    const calls = [
      call({ id: 1, marketId: "a", madeAt: new Date("2026-12-01T15:00:00Z") }),
      call({ id: 2, marketId: "b", madeAt: new Date("2026-12-01T20:00:00Z") }),
      call({ id: 3, marketId: "c", madeAt: new Date("2026-12-02T03:00:00Z") }), // still Dec 1 in ET
      call({ id: 4, marketId: "d", madeAt: new Date("2026-12-02T15:00:00Z") }),
    ];
    const l = computeLedger(calls, results({}), { ...book, maxNewPerDay: 2 });
    expect(l.positions.map((p) => p.legs[0]!.marketId)).toEqual(["a", "b", "d"]);
    expect(l.skipped).toEqual([expect.objectContaining({ callIds: [3], reason: "daily limit reached" })]);
  });

  it("takes only the desks and categories chosen, and leaves out markets blocked in Michigan", () => {
    const calls = [
      call({ id: 1, marketId: "a", desk: "gap" }),
      call({ id: 2, marketId: "b", desk: "news" }),
      call({ id: 3, marketId: "c", category: "weather" }),
      call({ id: 4, marketId: "d", tradableInMi: false, category: "sports" }),
    ];
    const l = computeLedger(calls, results({}), { ...book, desks: ["gap"], categories: ["economics", "sports"] });
    expect(l.positions.map((p) => p.legs[0]!.marketId)).toEqual(["a"]);
    const why = Object.fromEntries(l.skipped.map((s) => [s.callIds[0], s.reason]));
    expect(why).toEqual({ 2: "desk not in the book", 3: "category not in the book", 4: "not tradable in Michigan" });
    const study = computeLedger(calls, results({}), { ...book, includeNotTradableInMi: true });
    expect(study.positions).toHaveLength(4);
  });

  it("does not stack a second position on a market it already holds", () => {
    const calls = [
      call({ id: 1, madeAt: new Date("2026-12-01T15:00:00Z") }),
      call({ id: 2, madeAt: new Date("2026-12-03T15:00:00Z") }), // a fresh call after the repeat window
    ];
    const open = computeLedger(calls, results({}), book);
    expect(open.positions).toHaveLength(1);
    expect(open.skipped[0]).toMatchObject({ callIds: [2], reason: "already holding this market" });
    // Scoring is unaffected: both calls are scored when the market resolves.
    const done = computeLedger(calls, results({ "kalshi|K-1": res("yes") }), book);
    expect(done.calls.every((c) => c.score.scored)).toBe(true);
  });

  it("treats the two legs of a cross-venue gap as one position that locks $1", () => {
    const a = call({ id: 1, groupId: "pair-1", side: "yes", extra: { minEdge: 0.01 } });
    const b = call({
      id: 2,
      groupId: "pair-1",
      venue: "polyus",
      marketId: "p-1",
      side: "no",
      feeTerms: P,
      yesBid: 0.5,
      yesAsk: 0.52,
      yesMid: 0.51,
      yesBids: [[0.5, 100], [0.44, 300]],
      yesAsks: [[0.52, 150]],
      extra: { minEdge: 0.01 },
    });
    const open = computeLedger([a, b], results({ "kalshi|K-1": res("yes") }), { ...book, positionDollars: 1000 });
    const p = open.positions[0]!;
    expect(open.positions).toHaveLength(1);
    expect(p.legs.map((l) => l.contracts)).toEqual([100, 100]);
    expect(p.status).toBe("open"); // one leg has no result yet

    // Both resolve the same way: exactly one leg pays, and the gap is banked.
    const same = computeLedger([a, b], results({ "kalshi|K-1": res("yes"), "polyus|p-1": res("yes") }), { ...book, positionDollars: 1000 }).positions[0]!;
    expect(same.status).toBe("closed");
    near(same.pnl, 100 - 90 - 1.68 - 2.75);

    // A false match: the venues resolve differently and both legs lose.
    const split = computeLedger([a, b], results({ "kalshi|K-1": res("no"), "polyus|p-1": res("yes") }), { ...book, positionDollars: 1000 }).positions[0]!;
    near(split.pnl, -(90 + 1.68 + 2.75));
  });

  it("builds the equity curve in the order positions closed", () => {
    const calls = [call({ id: 1, marketId: "late" }), call({ id: 2, marketId: "early" })];
    const l = computeLedger(calls, results({ "kalshi|late": res("yes", "2026-12-20T00:00:00Z"), "kalshi|early": res("no", "2026-12-05T00:00:00Z") }), book);
    expect(l.equity.map((e) => e.positionKey)).toEqual(["call-2", "call-1"]);
    near(l.equity[1]!.cumulative, l.equity[0]!.pnl + l.equity[1]!.pnl);
    near(l.totals.pnl, l.equity[1]!.cumulative);
    near(l.desks[0]!.pnl, l.totals.pnl);
  });

  it("gives the same answer whenever it is run: nothing after the call is consulted", () => {
    const calls = [call({ id: 1 })];
    const r = results({ "kalshi|K-1": res("yes") });
    const early = computeLedger(calls, r, book, new Date("2026-12-11T00:00:00Z"));
    const late = computeLedger(calls, r, book, new Date("2030-01-01T00:00:00Z"));
    expect(late.calls[0]!.score).toEqual(early.calls[0]!.score);
    expect(late.positions).toEqual(early.positions);
  });
});
