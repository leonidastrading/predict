import { describe, expect, it } from "vitest";
import { kalshiFeeTerms, orderFee, polyusFeeTerms } from "@/rules/fees";
import { bidsFor, paperSell } from "@/rules/fill";
import { exitDays, exitValue, sideBid, type ExitCall } from "@/rules/measures";

const K = kalshiFeeTerms({ feeType: "quadratic", multiplier: 1 });
const P = polyusFeeTerms(0.11);

describe("paper sale", () => {
  it("sells into our side's bids, best first, never for more than shown", () => {
    const book = { yesBids: [[0.6, 50], [0.58, 100]] as [number, number][], yesAsks: [[0.62, 30], [0.65, 40]] as [number, number][] };
    const s = paperSell("yes", book, K, 120);
    expect(s).toMatchObject({ wanted: 120, sold: 120, parts: [{ price: 0.6, qty: 50 }, { price: 0.58, qty: 70 }] });
    expect(s.fee).toBeCloseTo(orderFee(K, s.parts).total, 9);
    // NO is sold into the YES asks, at 1 - p.
    expect(bidsFor("no", book)).toEqual([[0.38, 30], [0.35, 40]]);
    const n = paperSell("no", book, K, 100);
    expect(n).toMatchObject({ sold: 70 });
  });
});

describe("what selling early would have made", () => {
  // 100 YES bought at 40¢ for $40 plus a $1 fee.
  const call: ExitCall = { side: "yes", fillContracts: 100, fillCost: 40, fillFee: 1, feeTerms: P, entryPrice: 0.4 };
  const snap = (at: string, bid: number, depth: [number, number][] | null) => ({
    readAt: new Date(at), yesBid: bid, yesAsk: bid + 0.02, yesBids: depth, yesAsks: depth ? [[bid + 0.02, 100]] as [number, number][] : null,
  });

  it("counts both fees, and only the contracts the bids could take", () => {
    const v = exitValue(call, snap("2026-12-02T15:00:00Z", 0.9, [[0.9, 100]]))!;
    const fee = orderFee(P, [{ price: 0.9, qty: 100 }]).total;
    expect(v).toMatchObject({ bid: 0.9, perContract: 0.5, sold: 100, depthKnown: true });
    expect(v.pnl).toBeCloseTo(90 - fee - 41, 2);
    const thin = exitValue(call, snap("2026-12-02T15:00:00Z", 0.9, [[0.9, 25]]))!;
    expect(thin.sold).toBe(25);
    expect(thin.pnl).toBeCloseTo(22.5 - orderFee(P, [{ price: 0.9, qty: 25 }]).total - 41 / 4, 2);
  });

  it("counts the whole fill at the best bid when a price showed no depth, and nothing when there is no bid", () => {
    expect(exitValue(call, snap("2026-12-02T15:00:00Z", 0.5, null))).toMatchObject({ sold: 100, depthKnown: false });
    expect(exitValue(call, { readAt: new Date(), yesBid: null, yesAsk: 0.5, yesBids: null, yesAsks: null })).toBeNull();
    expect(sideBid("no", { yesBid: 0.3, yesAsk: 0.35 })).toBe(0.65);
  });

  it("summarizes each Eastern Time day: its high, low and last", () => {
    const days = exitDays(call, [
      snap("2026-12-03T04:00:00Z", 0.7, null), // 11 PM ET on Dec 2
      snap("2026-12-02T15:00:00Z", 0.5, null),
      snap("2026-12-02T20:00:00Z", 0.9, null),
      snap("2026-12-03T15:00:00Z", 0.1, null),
    ]);
    expect(days.map((d) => [d.day, d.high.bid, d.low.bid, d.last.bid, d.reads])).toEqual([
      ["2026-12-02", 0.9, 0.5, 0.7, 3],
      ["2026-12-03", 0.1, 0.1, 0.1, 1],
    ]);
  });
});
