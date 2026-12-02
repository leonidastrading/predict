import { describe, expect, it } from "vitest";
import type { CallRow } from "@/lib/calls";
import { computeLedger, type MarketMarks, type ResolutionInfo } from "@/lib/ledger";
import { DEFAULT_SETTINGS, type BookSettings } from "@/lib/settings";
import { kalshiFeeTerms } from "@/rules/fees";
import {
  MEASURE_RULES,
  calibrationBins,
  closingLineValue,
  entryPrice,
  groupKeys,
  linkGroups,
  luckTest,
  type LuckCall,
} from "@/rules/measures";

const K = kalshiFeeTerms({ feeType: "quadratic", multiplier: 1 });
const book: BookSettings = { ...DEFAULT_SETTINGS.book, positionDollars: 100, maxNewPerDay: 10, maxPerRelease: 0 };

let nextId = 1;
function call(over: Partial<CallRow> = {}): CallRow {
  const id = over.id ?? nextId++;
  return {
    id,
    madeAt: new Date("2026-12-01T15:00:00Z"),
    desk: "data.inflation",
    venue: "kalshi",
    marketId: `K-${id}`,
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
    yesBids: [[0.38, 500]],
    yesAsks: [[0.4, 500]],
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

const res = (outcome: ResolutionInfo["outcome"], at = "2026-12-10T17:00:00Z"): ResolutionInfo => ({
  outcome,
  settlementValue: outcome === "yes" ? 1 : outcome === "no" ? 0 : null,
  resolvedAt: new Date(at),
  seenAt: new Date(at),
  source: "venue",
});
const near = (a: number | null | undefined, b: number, eps = 1e-6) => expect(Math.abs((a ?? NaN) - b)).toBeLessThan(eps);

describe("calibration bins", () => {
  it("puts each probability in its tenth and leaves empty bins out", () => {
    const bins = calibrationBins([
      { p: 0.3, y: 1 },
      { p: 0.35, y: 0 },
      { p: 0.7, y: 1 },
      { p: 1, y: 1 },
      { p: 0, y: 0 },
    ]);
    expect(bins.map((b) => [b.lo, b.n])).toEqual([
      [0, 1],
      [0.3, 2],
      [0.7, 1],
      [0.9, 1],
    ]);
    const b3 = bins.find((b) => b.lo === 0.3)!;
    near(b3.meanForecast, 0.325);
    near(b3.observed, 0.5);
  });
});

describe("closing line value", () => {
  it("is our side's closing midpoint less what we paid", () => {
    near(closingLineValue("yes", 0.4, 0.55), 0.15);
    near(closingLineValue("no", 0.6, 0.55), -0.15);
  });

  it("uses the average fill, else the side's best ask", () => {
    expect(entryPrice({ side: "yes", fillAvgPrice: 0.41, yesBid: 0.38, yesAsk: 0.4 })).toBe(0.41);
    expect(entryPrice({ side: "yes", fillAvgPrice: null, yesBid: 0.38, yesAsk: 0.4 })).toBe(0.4);
    expect(entryPrice({ side: "no", fillAvgPrice: null, yesBid: 0.38, yesAsk: 0.4 })).toBe(0.62);
    expect(entryPrice({ side: "no", fillAvgPrice: null, yesBid: null, yesAsk: 0.4 })).toBeNull();
  });
});

describe("luck test", () => {
  const sure = (group: string): LuckCall => ({ group, pnl: 50, staked: 100, otherPnl: -100, otherStaked: 100 });

  it("is the same every time for the same calls", () => {
    const calls = Array.from({ length: 12 }, (_, i) => ({ ...sure(`g${i}`), pnl: i % 3 === 0 ? -100 : 40 }));
    expect(luckTest(calls, "seed")).toEqual(luckTest(calls, "seed"));
  });

  it("calls a steady winner over many separate events unlikely to be luck", () => {
    const r = luckTest(Array.from({ length: 12 }, (_, i) => sure(`g${i}`)), "x")!;
    expect(r.groups).toBe(12);
    expect(r.share).toBeLessThan(0.01);
    expect(r.verdict).toBe("unlikely to be luck alone");
  });

  it("treats forty calls on one release as one coin", () => {
    const r = luckTest(Array.from({ length: 40 }, () => sure("release 2026-12-10")), "x")!;
    expect(r.groups).toBe(1);
    expect(r.verdict).toBe("too few separate events to tell");
    expect(r.share).toBeGreaterThan(0.4);
    expect(r.share).toBeLessThan(0.6);
  });

  it("needs a minimum number of separate events before it gives a verdict", () => {
    const r = luckTest(Array.from({ length: MEASURE_RULES.luckTest.minGroups - 1 }, (_, i) => sure(`g${i}`)), "x")!;
    expect(r.verdict).toBe("too few separate events to tell");
  });

  it("links calls that share a release or an event into one group", () => {
    const base = { venue: "kalshi", marketId: "M", eventId: "E" };
    expect(groupKeys({ ...base, extra: { releaseDay: "2026-12-10" } })).toEqual(["event kalshi:E", "release 2026-12-10"]);
    expect(groupKeys({ ...base, extra: { station: "KNYC", day: "2026-12-02" } })).toEqual(["event kalshi:E", "station KNYC on 2026-12-02"]);
    expect(groupKeys({ ...base, eventId: null, extra: {} })).toEqual(["event kalshi:M"]);
    const g = linkGroups([
      { id: 1, keys: ["event kalshi:KXCPI-26NOV", "release 2026-12-10"] }, // CPI rung
      { id: 2, keys: ["event kalshi:KXCPICORE-26NOV", "release 2026-12-10"] }, // core CPI, same release
      { id: 3, keys: ["event kalshi:KXCPICORE-26NOV"] }, // a news call on the core CPI event
      { id: 4, keys: ["event kalshi:KXU3-26DEC", "release 2027-01-08"] },
      { id: 5, keys: ["event polyus:other"] },
    ]);
    expect(g.get(1)).toBe("release 2026-12-10");
    expect(g.get(2)).toBe("release 2026-12-10");
    expect(g.get(3)).toBe("release 2026-12-10"); // linked through its event
    expect(g.get(4)).toBe("release 2027-01-08");
    expect(g.get(5)).toBe("event polyus:other");
  });
});

describe("the new measures in the ledger", () => {
  it("marks hits, and the hit rate counts scored calls only", () => {
    const a = call({ id: 101, marketId: "A" });
    const b = call({ id: 102, marketId: "B", side: "no", ourProbYes: 0.3 });
    const c = call({ id: 103, marketId: "C" });
    const l = computeLedger([a, b, c], new Map([["kalshi|A", res("yes")], ["kalshi|B", res("yes")]]), book);
    expect(l.calls.map((x) => x.hit)).toEqual([true, false, null]);
    const d = l.desks.find((x) => x.desk === "data.inflation")!;
    expect(d.hits).toBe(1);
    near(d.hitRate, 0.5);
  });

  it("takes the closing line from the logged close, and only a 'so far' figure while open", () => {
    const a = call({ id: 111, marketId: "A" });
    const b = call({ id: 112, marketId: "B", side: "no", fillAvgPrice: 0.62 });
    const c = call({ id: 113, marketId: "C" });
    const d = call({ id: 114, marketId: "D" });
    const marks = new Map<string, MarketMarks>([
      ["kalshi|A", { closedAt: new Date("2026-12-10T15:00:00Z"), close: { yesMid: 0.55, readAt: new Date("2026-12-10T14:55:00Z") }, latest: null }],
      ["kalshi|B", { closedAt: new Date("2026-12-10T15:00:00Z"), close: { yesMid: 0.55, readAt: new Date("2026-12-10T14:55:00Z") }, latest: null }],
      ["kalshi|C", { closedAt: null, close: null, latest: { yesMid: 0.45, readAt: new Date("2026-12-02T15:00:00Z") } }],
      ["kalshi|D", { closedAt: new Date("2026-12-10T15:00:00Z"), close: null, latest: null }],
    ]);
    const l = computeLedger([a, b, c, d], new Map(), book, new Date("2026-12-11T00:00:00Z"), marks);
    const [la, lb, lc, ld] = l.calls;
    near(la!.clv, 0.15);
    near(lb!.clv, 0.45 - 0.62);
    expect(lc!.clv).toBeNull();
    expect(lc!.clvReason).toBe("market still open");
    near(lc!.moveSoFar, 0.05);
    expect(ld!.clvReason).toBe("no two-sided price logged before the close");
    const desk = l.desks[0]!;
    expect(desk.clvCalls).toBe(2);
    near(desk.clvBeat, 0.5);
    expect(desk.moveCalls).toBe(1);
    // Where each call's side stands now, for display: at the close, the latest price, or nothing known.
    expect([la!.nowBasis, lb!.nowBasis, lc!.nowBasis, ld!.nowBasis]).toEqual(["at close", "at close", "latest", null]);
    near(la!.pnlPerContract, 0.15);
    near(lb!.nowPrice, 0.45);
    near(lb!.pnlPerContract, 0.45 - 0.62);
    near(lc!.pnlPerContract, 0.05);
    expect(ld!.pnlPerContract).toBeNull();
  });

  it("once settled, values our side at what it paid out", () => {
    const a = call({ id: 131, marketId: "S1" });
    const b = call({ id: 132, marketId: "S2", side: "no", fillAvgPrice: 0.62 });
    const l = computeLedger([a, b], new Map([["kalshi|S1", res("yes")], ["kalshi|S2", res("yes")]]), book);
    const [la, lb] = l.calls;
    expect(la!.nowBasis).toBe("settled");
    near(la!.nowPrice, 1);
    near(la!.pnlPerContract, 1 - la!.entryPrice!);
    near(lb!.nowPrice, 0);
    near(lb!.pnlPerContract, -0.62);
  });

  it("splits scored calls into an earlier and a later half, and bins them for calibration", () => {
    const calls = [0, 1, 2, 3].map((i) =>
      call({ id: 120 + i, marketId: `H${i}`, madeAt: new Date(Date.UTC(2026, 11, 1 + i, 15)), ourProbYes: 0.45 + i * 0.1 }),
    );
    const r = new Map(calls.map((c, i) => [`kalshi|${c.marketId}`, res(i % 2 === 0 ? "yes" : "no")] as const));
    const d = computeLedger(calls, r, book).desks[0]!;
    expect(d.halves!.earlier.calls).toBe(2);
    expect(d.halves!.later.calls).toBe(2);
    expect(d.halves!.earlier.from.toISOString()).toBe("2026-12-01T15:00:00.000Z");
    expect(d.calibration.ours.reduce((s, b) => s + b.n, 0)).toBe(4);
    expect(d.calibration.market).toHaveLength(1); // every call had the same market price
  });

  it("runs the luck test per desk, but not for the gap desk or the baselines", () => {
    const calls = Array.from({ length: 10 }, (_, i) =>
      call({ id: 140 + i, marketId: `L${i}`, extra: { releaseDay: `2026-12-${String(10 + i).padStart(2, "0")}` } }),
    );
    const gap = call({ id: 160, desk: "gap", marketId: "G" });
    const base = call({ id: 161, desk: "base.random", marketId: "R" });
    const r = new Map([...calls, gap, base].map((c) => [`kalshi|${c.marketId}`, res("yes")] as const));
    const l = computeLedger([...calls, gap, base], r, book);
    const d = l.desks.find((x) => x.desk === "data.inflation")!;
    expect(d.luck!.groups).toBe(10);
    expect(d.luck!.verdict).toBe("unlikely to be luck alone");
    expect(l.desks.find((x) => x.desk === "gap")!.luck).toBeNull();
    expect(l.desks.find((x) => x.desk === "gap")!.luckNote).toMatch(/locked pair/);
    expect(l.desks.find((x) => x.desk === "base.random")!.luck).toBeNull();
  });
});

describe("book settings: cash, minimum edge, open positions", () => {
  const day1 = new Date("2026-12-01T15:00:00Z");
  const day3 = new Date("2026-12-03T15:00:00Z");

  it("skips a position it cannot pay for, and gets the money back only when a position settles", () => {
    const a = call({ id: 201, marketId: "A", madeAt: day1 });
    const b = call({ id: 202, marketId: "B", madeAt: new Date("2026-12-01T16:00:00Z") });
    const c = call({ id: 203, marketId: "C", madeAt: day3 });
    const r = new Map([["kalshi|A", res("yes", "2026-12-02T12:00:00Z")]]);
    const l = computeLedger([a, b, c], r, { ...book, startingCash: 150 });
    expect(l.positions.map((p) => p.key)).toEqual(["call-201", "call-203"]);
    expect(l.skipped.map((s) => [s.key, s.reason])).toEqual([["call-202", "not enough cash"]]);
    const open = l.positions.find((p) => p.key === "call-203")!;
    const closed = l.positions.find((p) => p.key === "call-201")!;
    near(l.totals.cash, 150 + closed.pnl! - (open.cost + open.fees));
    near(l.totals.returnOnStart, closed.pnl! / 150);
  });

  it("takes only calls with at least the book's minimum edge", () => {
    const a = call({ id: 211, marketId: "A", edgeAfterFees: 0.0332 });
    const b = call({ id: 212, marketId: "B", edgeAfterFees: 0.08 });
    const l = computeLedger([a, b], new Map(), { ...book, minEdge: 0.05 });
    expect(l.positions.map((p) => p.key)).toEqual(["call-212"]);
    expect(l.skipped[0]!.reason).toBe("edge below the book's minimum");
  });

  it("holds at most the set number of positions open at once", () => {
    const a = call({ id: 221, marketId: "A", madeAt: day1 });
    const b = call({ id: 222, marketId: "B", madeAt: new Date("2026-12-01T16:00:00Z") });
    const c = call({ id: 223, marketId: "C", madeAt: day3 });
    const r = new Map([["kalshi|A", res("no", "2026-12-02T12:00:00Z")]]);
    const l = computeLedger([a, b, c], r, { ...book, maxOpen: 1 });
    expect(l.positions.map((p) => p.key)).toEqual(["call-221", "call-223"]);
    expect(l.skipped.map((s) => s.reason)).toEqual(["too many positions open"]);
  });

  it("caps the dollars open on one release, counting linked calls", () => {
    const rel = { releaseDay: "2026-12-10" };
    const a = call({ id: 241, marketId: "A", extra: rel });
    const b = call({ id: 242, marketId: "B", extra: rel, madeAt: new Date("2026-12-01T16:00:00Z") });
    const c = call({ id: 243, marketId: "C", extra: { releaseDay: "2026-12-11" }, madeAt: new Date("2026-12-01T17:00:00Z") });
    const l = computeLedger([a, b, c], new Map(), { ...book, maxPerRelease: 150 });
    expect(l.positions.map((p) => p.key)).toEqual(["call-241", "call-243"]);
    expect(l.skipped.map((s) => [s.key, s.reason])).toEqual([["call-242", "cap for one release or event reached"]]);
    expect(l.positions[0]!.groups).toEqual(["release 2026-12-10"]);
    // Once the first position settles, the release has room again.
    const later = call({ id: 244, marketId: "D", extra: rel, madeAt: new Date("2026-12-12T15:00:00Z") });
    const l2 = computeLedger([a, later], new Map([["kalshi|A", res("yes", "2026-12-10T14:00:00Z")]]), { ...book, maxPerRelease: 150 });
    expect(l2.positions).toHaveLength(2);
  });

  it("never changes a call or its score when the book settings change", () => {
    const calls = [call({ id: 231, marketId: "A" }), call({ id: 232, marketId: "B", edgeAfterFees: 0.01 })];
    const r = new Map([["kalshi|A", res("yes")], ["kalshi|B", res("no")]]);
    const loose = computeLedger(calls, r, book);
    const strict = computeLedger(calls, r, { ...book, startingCash: 100, minEdge: 0.05, maxOpen: 1, maxPerRelease: 50 });
    expect(strict.calls.map((c) => [c.score, c.hit, c.referencePnl])).toEqual(loose.calls.map((c) => [c.score, c.hit, c.referencePnl]));
    expect(strict.desks.map((d) => [d.brierOurs, d.hitRate, d.luck])).toEqual(loose.desks.map((d) => [d.brierOurs, d.hitRate, d.luck]));
  });
});
