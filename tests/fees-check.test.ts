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
});
