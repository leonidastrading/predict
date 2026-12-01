import { describe, expect, it } from "vitest";
import { groupTakerOrders } from "@/jobs/fees";
import { kalshiOrderFee } from "@/rules/fees";
import type { AccountFill } from "@/venues/accounts";

const fill = (o: Partial<AccountFill>): AccountFill => ({
  id: "f", orderId: "o1", at: new Date("2026-12-01T15:00:00Z"), market: "KX-1", side: "yes", action: "buy", contracts: 10, price: 0.4, fee: 0.17, taker: true, note: "", ...o,
});

describe("fee check against real fills", () => {
  it("groups taker fills by order and leaves out maker fills and fills without a fee", () => {
    const g = groupTakerOrders([fill({}), fill({ id: "f2" }), fill({ id: "m", taker: false }), fill({ id: "n", fee: null }), fill({ id: "x", orderId: "o2" })]);
    expect([...g.keys()]).toEqual(["o1", "o2"]);
    expect(g.get("o1")).toHaveLength(2);
  });

  it("reproduces Kalshi's own worked example: one contract at 5.5 cents", () => {
    // docs.kalshi.com/getting_started/fee_rounding: model fee $0.00363825, trade fee $0.003639.
    const f = kalshiOrderFee([{ price: 0.055, qty: 1 }], 0.07);
    expect(f.exact).toBeCloseTo(0.00363825, 10);
  });

  it("reproduces Kalshi's fee schedule table for 100 contracts (effective July 7, 2026)", () => {
    // The schedule's table rounds up to the cent; the model keeps hundredths of a cent, as the formula says.
    const table: [number, number][] = [
      [0.01, 0.07], [0.05, 0.34], [0.1, 0.63], [0.15, 0.9], [0.2, 1.12], [0.25, 1.32], [0.3, 1.47], [0.35, 1.6],
      [0.4, 1.68], [0.45, 1.74], [0.5, 1.75], [0.55, 1.74], [0.6, 1.68], [0.65, 1.6], [0.7, 1.47], [0.75, 1.32],
      [0.8, 1.12], [0.85, 0.9], [0.9, 0.63], [0.95, 0.34], [0.99, 0.07],
    ];
    for (const [price, fee] of table) {
      const f = kalshiOrderFee([{ price, qty: 100 }], 0.07);
      expect(Math.ceil(f.exact * 100 - 1e-9) / 100).toBeCloseTo(fee, 10);
      expect(Math.abs(f.total - fee)).toBeLessThan(0.01);
    }
  });
});
