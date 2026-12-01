import { describe, expect, it } from "vitest";
import {
  KALSHI_FEE_RULES,
  bankersCents,
  kalshiFeeTerms,
  kalshiOrderFee,
  polyusFeeTerms,
  polyusOrderFee,
} from "@/rules/fees";
import { asksFor, edgeAfterFees, limitPriceFor, paperBuy, type BookView } from "@/rules/fill";
import { bestLockedGap, consensusYesA, lockedDirections, lockedGap, midYes, quotedGap } from "@/rules/gap";
import { brier, logLoss, marketProbYes, payoutPerContract, scoreCall } from "@/rules/scoring";
import { freezeBlockers, rulesManifest, rulesVersion } from "@/rules/version";
import { contentHash } from "@/lib/hash";

const K = kalshiFeeTerms({ feeType: "quadratic", multiplier: 1 });
const P = polyusFeeTerms(0.11);
const near = (a: number, b: number, eps = 1e-9) => expect(Math.abs(a - b)).toBeLessThan(eps);

describe("Polymarket US fees (docs.polymarket.us/fees)", () => {
  it("uses banker's rounding to the cent", () => {
    expect(bankersCents(0.025)).toBe(2); // the doc's own example: $0.025 -> $0.02
    expect(bankersCents(0.035)).toBe(4); // and $0.035 -> $0.04
    expect(bankersCents(0.005)).toBe(0);
    expect(bankersCents(0.015)).toBe(2);
    expect(bankersCents(1.7375)).toBe(174);
  });

  it("reproduces the published 100-contract fee table (coefficient 0.0695)", () => {
    // Price -> "Taker Pays" from the Standard Fee Schedule by Price table.
    const table: [number, number][] = [
      [0.01, 0.07], [0.03, 0.2], [0.05, 0.33], [0.1, 0.63], [0.2, 1.11], [0.25, 1.3], [0.33, 1.54],
      [0.47, 1.73], [0.5, 1.74], [0.65, 1.58], [0.75, 1.3], [0.9, 0.63], [0.97, 0.2], [0.99, 0.07],
    ];
    for (const [price, fee] of table) {
      near(polyusOrderFee([{ price, qty: 100 }], 0.0695).total, fee);
    }
  });

  it("charges an order filled at several prices the rounded cumulative fee, never more", () => {
    const parts = [
      { price: 0.4, qty: 3 },
      { price: 0.41, qty: 3 },
    ];
    const exact = 0.11 * 3 * 0.4 * 0.6 + 0.11 * 3 * 0.41 * 0.59;
    const fee = polyusOrderFee(parts, 0.11);
    near(fee.exact, exact);
    near(fee.total, 0.16); // exact is about $0.159
  });

  it("can round a small order's fee to zero, as the venue says", () => {
    expect(polyusOrderFee([{ price: 0.99, qty: 1 }], 0.11).total).toBe(0);
  });

  it("is unusable without a coefficient", () => {
    expect(polyusFeeTerms(null).usable).toBe(false);
    expect(P).toMatchObject({ usable: true, theta: 0.11 });
  });
});

describe("Kalshi fees (docs.kalshi.com/getting_started/fee_rounding)", () => {
  it("reproduces the docs' worked example for a $0.01-precision account", () => {
    // Buy 1 contract at $0.055: model fee $0.00363825, trade fee $0.003639,
    // balance change -$0.06, so trade fee plus rounding fee is exactly $0.005.
    const fee = kalshiOrderFee([{ price: 0.055, qty: 1 }], 0.07, 0.01);
    near(fee.exact, 0.00363825, 1e-12);
    near(fee.total, 0.005);
  });

  it("uses $0.0001 precision for an ordinary (Direct member) account", () => {
    // Same fill: owed 0.055 + 0.003639 = 0.058639 -> next $0.0001 is 0.0587 -> fee 0.0037.
    near(kalshiOrderFee([{ price: 0.055, qty: 1 }], 0.07).total, 0.0037);
    expect(KALSHI_FEE_RULES.balancePrecision).toBe(0.0001);
  });

  it("rebates accumulated rounding so several fills cost what one equal fill would", () => {
    // Three 1-contract fills at $0.10 with $0.01 precision: each owes 0.1063,
    // rounds to 0.11 (0.0037 over). By the third fill 0.0111 has accumulated,
    // so a whole cent comes back: total 0.02, the same as one 3-contract fill.
    const three = kalshiOrderFee([{ price: 0.1, qty: 1 }, { price: 0.1, qty: 1 }, { price: 0.1, qty: 1 }], 0.07, 0.01);
    const one = kalshiOrderFee([{ price: 0.1, qty: 3 }], 0.07, 0.01);
    near(three.total, 0.02);
    near(one.total, 0.02);
  });

  it("never charges less than the model fee, and at most one precision step more per fill", () => {
    for (const price of [0.03, 0.17, 0.5, 0.83, 0.97]) {
      for (const qty of [1, 7, 100, 2500]) {
        const f = kalshiOrderFee([{ price, qty }], 0.07);
        expect(f.total).toBeGreaterThanOrEqual(f.exact - 1e-9);
        expect(f.total).toBeLessThan(f.exact + 0.0001 + 1e-6 + 1e-9);
      }
    }
  });

  it("applies the series multiplier and an event override", () => {
    expect(kalshiFeeTerms({ feeType: "quadratic", multiplier: 0.5 }).theta).toBeCloseTo(0.035, 12);
    expect(kalshiFeeTerms({ feeType: "quadratic_with_maker_fees", multiplier: 1 }).theta).toBeCloseTo(0.07, 12);
    expect(kalshiFeeTerms({ feeType: "quadratic", multiplier: 0 }).theta).toBe(0);
    const over = kalshiFeeTerms({ feeType: "quadratic", multiplier: 1, override: { feeType: null, multiplier: 2 } });
    expect(over.theta).toBeCloseTo(0.14, 12);
    expect(over.source).toMatch(/override/);
  });

  it("refuses to guess: unknown or unread fee types are unusable", () => {
    expect(kalshiFeeTerms({ feeType: null, multiplier: null }).usable).toBe(false);
    expect(kalshiFeeTerms({ feeType: "flat", multiplier: 1 })).toMatchObject({ usable: false });
    expect(kalshiFeeTerms({ feeType: "flat", multiplier: 1 }).why).toMatch(/not modelled/);
  });

  it("has the rate confirmed from the fee schedule, so nothing blocks a freeze", () => {
    // Confirmed by the owner on 2026-12-01 from Kalshi's fee schedule (effective July 7, 2026).
    expect(KALSHI_FEE_RULES.rateConfirmed).toBe(true);
    expect(KALSHI_FEE_RULES.rateSource).toMatch(/July 7, 2026/);
    expect(freezeBlockers()).toEqual([]);
  });
});

const book: BookView = {
  yesBids: [
    [0.42, 13],
    [0.41, 10],
    [0.35, 11],
  ],
  yesAsks: [
    [0.44, 17],
    [0.45, 20],
    [0.55, 29],
  ],
};

describe("paper fills", () => {
  it("a NO buyer faces the YES bids turned around, cheapest first", () => {
    expect(asksFor("no", book)).toEqual([
      [0.58, 13],
      [0.59, 10],
      [0.65, 11],
    ]);
    expect(asksFor("yes", book)[0]).toEqual([0.44, 17]);
  });

  it("fills at the ask, level by level, with the venue's fee", () => {
    const f = paperBuy("yes", book, K, { maxContracts: 30 });
    expect(f.contracts).toBe(30);
    expect(f.parts).toEqual([
      { price: 0.44, qty: 17 },
      { price: 0.45, qty: 13 },
    ]);
    near(f.cost, 17 * 0.44 + 13 * 0.45);
    expect(f.avgPrice).toBeCloseTo(0.4443, 4);
    near(f.fee, kalshiOrderFee(f.parts, 0.07).total);
    expect(f.limitedBy).toBe("");
  });

  it("never fills more than the depth shown", () => {
    const f = paperBuy("yes", book, K, { maxContracts: 500 });
    expect(f.contracts).toBe(66);
    expect(f.limitedBy).toBe("depth");
    expect(f.depthAvailable).toBe(66);
  });

  it("stops at the price limit", () => {
    const f = paperBuy("yes", book, K, { maxContracts: 500, limitPrice: 0.45 });
    expect(f.contracts).toBe(37);
    expect(f.limitedBy).toBe("price limit");
    expect(paperBuy("yes", book, K, { maxContracts: 5, limitPrice: 0.3 })).toMatchObject({ contracts: 0, limitedBy: "price limit" });
  });

  it("keeps cost plus fee inside a dollar stake", () => {
    const f = paperBuy("no", book, P, { maxDollars: 10 });
    expect(f.cost + f.fee).toBeLessThanOrEqual(10 + 1e-9);
    // One more contract at the next price would not fit.
    const more = polyusOrderFee([...f.parts, { price: 0.59, qty: 1 }], 0.11).total;
    expect(f.cost + 0.59 + more).toBeGreaterThan(10);
    expect(f.limitedBy).toBe("");
    expect(paperBuy("yes", book, K, { maxDollars: 0.2 })).toMatchObject({ contracts: 0, limitedBy: "stake too small" });
  });

  it("reports why no fill was possible", () => {
    expect(paperBuy("yes", { yesBids: book.yesBids, yesAsks: [] }, K, { maxContracts: 1 }).limitedBy).toBe("no asks shown");
    expect(paperBuy("no", { yesBids: [], yesAsks: book.yesAsks }, K, { maxContracts: 1 }).limitedBy).toBe("no asks shown");
    expect(paperBuy("yes", book, kalshiFeeTerms({ feeType: null, multiplier: null }), { maxContracts: 1 }).limitedBy).toBe("fee not known");
  });

  it("ignores fractional scraps and prices at the extremes", () => {
    const odd: BookView = { yesBids: [], yesAsks: [[0.995, 50], [0.5, 0.7], [0.6, 2.9]] };
    const f = paperBuy("yes", odd, K, { maxContracts: 10 });
    expect(f.parts).toEqual([{ price: 0.6, qty: 2 }]);
  });

  it("edge after fees is what we think it is worth minus all we paid", () => {
    const f = paperBuy("yes", book, K, { maxContracts: 10 });
    near(edgeAfterFees(0.5, f)!, Math.round((0.5 - (f.cost + f.fee) / 10) * 1e4) / 1e4);
    // The limit price is the dearest price that still leaves the minimum edge.
    const lim = limitPriceFor(0.5, 0.02, K)!;
    expect(0.5 - lim - 0.07 * lim * (1 - lim)).toBeGreaterThanOrEqual(0.02 - 1e-9);
    const next = lim + 0.001;
    expect(0.5 - next - 0.07 * next * (1 - next)).toBeLessThan(0.02);
  });
});

describe("cross-venue gap", () => {
  // Kalshi sells YES at 0.40; Polymarket US bids 0.50 for YES (so NO costs 0.50 there).
  const kalshi: BookView = { yesBids: [[0.38, 200]], yesAsks: [[0.4, 100], [0.46, 100]] };
  const poly: BookView = { yesBids: [[0.5, 100], [0.44, 300]], yesAsks: [[0.52, 150]] };

  it("locks $1 for less than $1 only after both asks and both fees", () => {
    const g = lockedGap({ side: "yes", book: kalshi, terms: K }, { side: "no", book: poly, terms: P })!;
    expect(g.contracts).toBe(100);
    near(g.cost, 40 + 50);
    near(g.legA.fee, 1.68); // 0.07 x 100 x 0.4 x 0.6
    near(g.legB.fee, 2.75); // 0.11 x 100 x 0.5 x 0.5
    near(g.lockedProfit, 100 - 90 - 1.68 - 2.75);
    expect(g.edgePerContract).toBeCloseTo(0.0557, 4);
    // The next levels (0.46 + 0.56) cost more than $1, so the walk stops on edge.
    expect(g.limitedBy).toBe("edge");
    expect(g.depthAvailable).toBe(100);
  });

  it("finds no gap when prices do not cross after fees", () => {
    const tight: BookView = { yesBids: [[0.41, 100]], yesAsks: [[0.43, 100]] };
    expect(lockedGap({ side: "yes", book: kalshi, terms: K }, { side: "no", book: tight, terms: P })).toBeNull();
    // A 3-cent raw gap is eaten by about 4.4 cents of fees.
    const small: BookView = { yesBids: [[0.43, 100]], yesAsks: [[0.45, 100]] };
    expect(lockedGap({ side: "yes", book: kalshi, terms: K }, { side: "no", book: small, terms: P })).toBeNull();
    expect(quotedGap(kalshi, small, "same")).toBeCloseTo(0.05, 4);
  });

  it("keeps both legs the same size and inside the stake, fees included", () => {
    const g = lockedGap({ side: "yes", book: kalshi, terms: K }, { side: "no", book: poly, terms: P }, { maxDollars: 50 })!;
    expect(g.legA.contracts).toBe(g.legB.contracts);
    expect(g.contracts).toBe(52);
    expect(g.cost + g.fees).toBeLessThanOrEqual(50 + 1e-9);
    expect(g.limitedBy).toBe("");
    const all = lockedGap({ side: "yes", book: kalshi, terms: K }, { side: "no", book: poly, terms: P }, { maxDollars: 1000 })!;
    expect(all.contracts).toBe(100);
  });

  it("is limited by the thinner side of the two books", () => {
    const thin: BookView = { yesBids: [[0.5, 7]], yesAsks: [[0.52, 150]] };
    const g = lockedGap({ side: "yes", book: kalshi, terms: K }, { side: "no", book: thin, terms: P }, { maxDollars: 1000 })!;
    expect(g.contracts).toBe(7);
    expect(g.limitedBy).toBe("depth");
  });

  it("refuses when either venue's fee is not known", () => {
    const unknown = kalshiFeeTerms({ feeType: null, multiplier: null });
    expect(lockedGap({ side: "yes", book: kalshi, terms: unknown }, { side: "no", book: poly, terms: P })).toBeNull();
  });

  it("picks the profitable direction, and handles markets worded the opposite way", () => {
    const best = bestLockedGap(kalshi, K, poly, P, "same")!;
    expect([best.sideA, best.sideB]).toEqual(["yes", "no"]);
    expect(lockedDirections("inverted")).toEqual([["yes", "yes"], ["no", "no"]]);
    // If Polymarket's market is the opposite wording, its YES is our hedge.
    const polyInverted: BookView = { yesBids: [[0.48, 150]], yesAsks: [[0.5, 100], [0.56, 300]] };
    const inv = bestLockedGap(kalshi, K, polyInverted, P, "inverted")!;
    expect([inv.sideA, inv.sideB]).toEqual(["yes", "yes"]);
    expect(inv.gap.contracts).toBe(100);
  });

  it("our probability is the average of the two venues' mid prices", () => {
    expect(midYes(kalshi)).toBeCloseTo(0.39, 4);
    expect(midYes(poly)).toBeCloseTo(0.51, 4);
    expect(consensusYesA(kalshi, poly, "same")).toBeCloseTo(0.45, 4);
    expect(consensusYesA(kalshi, poly, "inverted")).toBeCloseTo(0.44, 4);
    expect(consensusYesA(kalshi, { yesBids: [], yesAsks: [[0.5, 1]] }, "same")).toBeNull();
  });
});

describe("scoring", () => {
  it("computes Brier score and log loss", () => {
    expect(brier(0.7, 1)).toBeCloseTo(0.09, 12);
    expect(brier(0.7, 0)).toBeCloseTo(0.49, 12);
    expect(logLoss(0.5, 1)).toBeCloseTo(Math.log(2), 12);
    expect(logLoss(1, 0)).toBeCloseTo(-Math.log(0.001), 9); // clipped, not infinite
  });

  it("takes the market's price as the mid of a two-sided quote", () => {
    expect(marketProbYes(0.4, 0.44)).toBeCloseTo(0.42, 12);
    expect(marketProbYes(null, 0.44)).toBeNull();
    expect(marketProbYes(0.4, null)).toBeNull();
  });

  it("scores ours against the market's", () => {
    const s = scoreCall({ isRepeat: false, fillPossible: true, ourProbYes: 0.6, marketProbYes: 0.5, outcome: "yes" });
    expect(s.scored).toBe(true);
    expect(s.brierOurs).toBeCloseTo(0.16, 12);
    expect(s.brierMarket).toBeCloseTo(0.25, 12);
    expect(s.beatMarket).toBe(true);
    expect(scoreCall({ isRepeat: false, fillPossible: true, ourProbYes: 0.6, marketProbYes: 0.5, outcome: "no" }).beatMarket).toBe(false);
  });

  it("gives every unscored call its reason", () => {
    const base = { isRepeat: false, fillPossible: true, ourProbYes: 0.6, marketProbYes: 0.5 as number | null, outcome: "yes" as const };
    expect(scoreCall({ ...base, isRepeat: true }).reason).toBe("repeat");
    expect(scoreCall({ ...base, fillPossible: false }).reason).toBe("no fill possible");
    expect(scoreCall({ ...base, marketProbYes: null }).reason).toBe("no two-sided market price at the call");
    expect(scoreCall({ ...base, outcome: null }).reason).toBe("not resolved yet");
    expect(scoreCall({ ...base, outcome: "disputed" }).reason).toBe("resolution disputed");
    expect(scoreCall({ ...base, outcome: "scalar" }).reason).toBe("market did not resolve to yes or no");
  });

  it("pays $1 to the winning side and the published value on a scalar result", () => {
    expect(payoutPerContract("yes", "yes", null)).toBe(1);
    expect(payoutPerContract("no", "yes", null)).toBe(0);
    expect(payoutPerContract("no", "no", null)).toBe(1);
    expect(payoutPerContract("yes", "scalar", 0.25)).toBe(0.25);
    expect(payoutPerContract("no", "scalar", 0.25)).toBe(0.75);
    expect(payoutPerContract("yes", null, null)).toBeNull();
    expect(payoutPerContract("yes", "disputed", null)).toBeNull();
  });
});

describe("rules version", () => {
  it("is stable, and covers fees, fills, scoring, the desk's gates and both prompts", () => {
    expect(rulesVersion()).toBe(rulesVersion());
    expect(rulesVersion()).toMatch(/^[0-9a-f]{16}$/);
    const m = rulesManifest();
    expect(Object.keys(m.prompts).sort()).toEqual(["gap.final", "gap.triage", "news.final", "news.triage"]);
    expect(m.fees.kalshi.takerRate).toBe(0.07);
    expect(m.desks.gap.arithmetic.minEdgePerContract).toBe(0.01);
    expect(m.desks.gap.queue.minHoursToClose).toBe(48);
    expect(m.scoring.repeatWindowHours).toBe(24);
  });

  it("changes when any rule changes", () => {
    const m = rulesManifest();
    const base = contentHash(m);
    expect(contentHash({ ...m, scoring: { ...m.scoring, repeatWindowHours: 12 } })).not.toBe(base);
    expect(contentHash({ ...m, prompts: { ...m.prompts, "gap.final": "edited" } })).not.toBe(base);
    expect(contentHash({ ...m, fees: { ...m.fees, kalshi: { ...m.fees.kalshi, rateConfirmed: false } } })).not.toBe(base);
  });
});

