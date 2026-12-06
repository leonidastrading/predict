import { describe, expect, it } from "vitest";
import { bookCurve, curveTimes } from "@/lib/equity";
import type { Position } from "@/lib/ledger";

const pos = (o: Partial<Position> & { key: string; openedAt: Date }): Position => ({
  desk: "news",
  day: "2026-12-01",
  category: "x",
  legs: [],
  groups: [],
  cost: 0,
  fees: 0,
  status: "open",
  payout: null,
  pnl: null,
  closedAt: null,
  ...o,
});
const leg = (marketId: string, side: "yes" | "no", contracts: number, cost: number, fee: number) => ({
  callId: 1, venue: "polyus", marketId, title: marketId, side, contracts, avgPrice: cost / contracts, cost, fee, outcome: null, payout: null,
});

describe("paper book curve, settled and open", () => {
  const a = pos({ key: "a", openedAt: new Date("2026-12-01T12:00:00Z"), legs: [leg("A", "yes", 100, 50, 1)], cost: 50, fees: 1 });
  const b = pos({
    key: "b", openedAt: new Date("2026-12-01T13:00:00Z"), legs: [leg("B", "no", 100, 40, 1)], cost: 40, fees: 1,
    status: "closed", payout: 100, pnl: 59, closedAt: new Date("2026-12-02T12:00:00Z"),
  });
  const mids: Record<string, number> = { A: 0.9, B: 0.3 };
  const mid = (_v: string, m: string, at: Date) => (at.getTime() < Date.parse("2026-12-01T14:00:00Z") ? null : mids[m]!);

  it("marks open positions at our side's midpoint and adds settled ones after they settle", () => {
    const [p1, p2, p3] = bookCurve([a, b], [new Date("2026-12-01T12:30:00Z"), new Date("2026-12-01T15:00:00Z"), new Date("2026-12-02T12:00:00Z")], mid);
    expect(p1).toMatchObject({ closed: 0, open: 0, total: 0, openPositions: 1, unpriced: 1 }); // no price yet: at cost
    // A: 100×0.9 − 51 = 39; B (NO): 100×0.7 − 41 = 29
    expect(p2).toMatchObject({ closed: 0, open: 68, total: 68, openPositions: 2, unpriced: 0 });
    expect(p3).toMatchObject({ closed: 59, open: 39, total: 98, openPositions: 1 });
  });

  it("samples from the first position to now, at least an hour apart, plus every settlement", () => {
    const ts = curveTimes([a, b], new Date("2026-12-02T18:00:00Z"));
    expect(ts[0]!.toISOString()).toBe("2026-12-01T12:00:00.000Z");
    expect(ts[ts.length - 1]!.toISOString()).toBe("2026-12-02T18:00:00.000Z");
    expect(ts.some((t) => t.getTime() === b.closedAt!.getTime())).toBe(true);
    expect(ts.length).toBeLessThanOrEqual(32);
    expect(curveTimes([], new Date())).toEqual([]);
  });
});
