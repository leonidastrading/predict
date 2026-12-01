// RULES: venue fee models for paper fills. Everything in src/rules shapes a
// call and is part of the rules version (see src/rules/version.ts).
//
// Paper fills always pay the venue's standard taker fee. Fee waivers, rebates,
// volume tiers and promotions are ignored, so paper results never look better
// than a plain retail account would get.

import type { Venue } from "@/venues/types";

/** One fill of an order: `qty` contracts at `price` dollars each. */
export interface FillPart {
  price: number;
  qty: number;
}

// ---------------------------------------------------------------------------
// Kalshi
// ---------------------------------------------------------------------------
// Fee model: rate x multiplier x contracts x price x (1 - price).
//   - multiplier and fee type come from the series (GET /series/{ticker}) and
//     can be overridden per event (GET /events/fee_changes).
//   - Rounding is documented at docs.kalshi.com/getting_started/fee_rounding:
//     trade fee = model fee rounded UP to $0.000001; then a rounding fee brings
//     the balance change onto the member's precision grid; rounding overpaid
//     across an order's fills is rebated in whole precision steps.
//   - An ordinary Kalshi account is a "Direct member": precision $0.0001.
//
// The base rate is CONFIRMED against Kalshi's fee schedule ("Trading Fees",
// last updated and effective July 7, 2026), which the owner read and pasted on
// 2026-12-01 because the PDF refuses automated reads:
//   taker: fees = round up(M x 0.07 x C x P x (1-P))
//   maker: fees = round up(M x 0.0175 x C x P x (1-P)), M default 0 unless indicated
//   "round up = rounds up such that the fee + positionCost is rounded to a centicent"
// The schedule's table of fees for 100 contracts is reproduced by the model
// (tests/fees-check.test.ts). Per-series multipliers come from Kalshi's API.
// Paper fills always take liquidity, so only the taker rate is charged.
export const KALSHI_FEE_RULES = {
  takerRate: 0.07,
  /** Charged only on resting orders that later fill; paper fills never rest, so it is recorded, not used. */
  makerRate: 0.0175,
  rateConfirmed: true,
  rateSource: "Kalshi fee schedule PDF, \"Trading Fees\", last updated and effective July 7, 2026 (read by the owner and pasted on 2026-12-01)",
  /** When the source above was last read. */
  checkedOn: "2026-12-01",
  /** Dollars. Direct members' balances move in steps of $0.0001. */
  balancePrecision: 0.0001,
  /** Series fee types whose taker fee follows the quadratic model. */
  quadraticTypes: ["quadratic", "quadratic_with_maker_fees", "quadratic_with_combo_maker_fees"],
} as const;

// ---------------------------------------------------------------------------
// Polymarket US
// ---------------------------------------------------------------------------
// docs.polymarket.us/fees: fee = theta x contracts x price x (1 - price), with
// theta from the market's feeCoefficient field. Fees are rounded to the nearest
// cent with banker's rounding, and an order's total never exceeds the banker's
// rounding of its cumulative exact fee. Paper fills charge exactly that cap
// (the most the venue could charge), since the split of a price level into
// individual resting orders is not visible in the book.
export const POLYUS_FEE_RULES = {
  source: "docs.polymarket.us/fees (Standard Trading; Standard Fee Rules)",
  rounding: "banker's rounding to the cent of the order's cumulative exact fee",
  checkedOn: "2026-12-01",
} as const;

/** The fee facts for one market at one moment, as published by the venue. */
export interface FeeTerms {
  venue: Venue;
  /** False when the fee cannot be computed (unknown type, series not read yet...). */
  usable: boolean;
  /** Per-contract coefficient: fee = theta x contracts x price x (1 - price). */
  theta: number | null;
  /** Kalshi only: the series (or event override) multiplier and fee type. */
  multiplier?: number | null;
  feeType?: string | null;
  /** Plain-language reason when not usable. */
  why?: string;
  /** Where these terms came from. */
  source: string;
}

const MICRO = 1_000_000;
const EPS = 1e-7;

/** Round a dollar amount UP to whole micro-dollars, tolerating float noise. */
function ceilMicro(dollars: number): number {
  const v = dollars * MICRO;
  const r = Math.round(v);
  return Math.abs(v - r) < EPS ? r : Math.ceil(v);
}

function roundMicro(dollars: number): number {
  return Math.round(dollars * MICRO);
}

/** Banker's rounding (round half to even) of dollars to whole cents. Returns cents. */
export function bankersCents(dollars: number): number {
  const n = dollars * 100;
  const f = Math.floor(n + EPS);
  const diff = n - f;
  if (Math.abs(diff - 0.5) < EPS) return f % 2 === 0 ? f : f + 1;
  return Math.round(n);
}

export function quadraticExactFee(theta: number, part: FillPart): number {
  return theta * part.qty * part.price * (1 - part.price);
}

export interface OrderFee {
  /** Total fee for the order, dollars. */
  total: number;
  /** The exact (unrounded) model fee, dollars, for reference. */
  exact: number;
}

/**
 * Kalshi taker fee for one order filled in `parts`, with the documented
 * rounding and per-order accumulator. `theta` = base rate x multiplier.
 */
export function kalshiOrderFee(
  parts: FillPart[],
  theta: number,
  /** Balance precision in dollars; the default is an ordinary (Direct member) account. */
  precision: number = KALSHI_FEE_RULES.balancePrecision,
): OrderFee {
  const step = Math.round(precision * MICRO);
  let acc = 0;
  let total = 0;
  let exact = 0;
  for (const p of parts) {
    if (p.qty <= 0) continue;
    const model = quadraticExactFee(theta, p);
    exact += model;
    const tradeFee = ceilMicro(model);
    const cost = roundMicro(p.price * p.qty);
    // A buyer's balance falls by cost + fees; it must land on the precision grid.
    const owed = cost + tradeFee;
    const aligned = Math.ceil(owed / step - EPS) * step;
    const roundingFee = aligned - owed;
    acc += roundingFee;
    // Rebate whole steps of accumulated rounding, never making this fill's fee negative.
    const maxRebate = Math.floor((tradeFee + roundingFee) / step) * step;
    const rebate = Math.min(Math.floor(acc / step) * step, maxRebate);
    acc -= rebate;
    total += tradeFee + roundingFee - rebate;
  }
  return { total: total / MICRO, exact };
}

/** Polymarket US taker fee for one order filled in `parts` (the documented cap). */
export function polyusOrderFee(parts: FillPart[], theta: number): OrderFee {
  let exact = 0;
  for (const p of parts) if (p.qty > 0) exact += quadraticExactFee(theta, p);
  return { total: bankersCents(exact) / 100, exact };
}

export function orderFee(terms: FeeTerms, parts: FillPart[]): OrderFee {
  if (!terms.usable || terms.theta === null) throw new Error(`fee terms not usable: ${terms.why ?? "unknown"}`);
  return terms.venue === "kalshi" ? kalshiOrderFee(parts, terms.theta) : polyusOrderFee(parts, terms.theta);
}

/** Exact fee for one more contract at `price` (used to decide whether a level is worth taking). */
export function marginalFee(terms: FeeTerms, price: number): number {
  if (!terms.usable || terms.theta === null) return Number.POSITIVE_INFINITY;
  return terms.theta * price * (1 - price);
}

// ---------------------------------------------------------------------------
// Building fee terms from what the catalogue logged
// ---------------------------------------------------------------------------

export interface KalshiFeeInputs {
  /** From the series, as read. */
  feeType: string | null;
  multiplier: number | null;
  /** The event override in force at the moment of the call, if any. */
  override?: { feeType: string | null; multiplier: number | null } | null;
}

export function kalshiFeeTerms(input: KalshiFeeInputs): FeeTerms {
  const feeType = input.override?.feeType ?? input.feeType;
  const multiplier = input.override?.multiplier ?? input.multiplier;
  const source = input.override ? "Kalshi series fee with an event override" : "Kalshi series fee";
  const base = { venue: "kalshi" as const, feeType, multiplier, source };
  if (!feeType || multiplier === null || multiplier === undefined) {
    return { ...base, usable: false, theta: null, why: "Kalshi fee details for this market have not been read yet" };
  }
  if (!(KALSHI_FEE_RULES.quadraticTypes as readonly string[]).includes(feeType)) {
    return { ...base, usable: false, theta: null, why: `Kalshi fee type "${feeType}" is not modelled` };
  }
  if (multiplier < 0) return { ...base, usable: false, theta: null, why: "Kalshi fee multiplier is negative" };
  return { ...base, usable: true, theta: KALSHI_FEE_RULES.takerRate * multiplier };
}

export function polyusFeeTerms(feeCoefficient: number | null | undefined): FeeTerms {
  const source = "Polymarket US market feeCoefficient";
  if (typeof feeCoefficient !== "number" || !Number.isFinite(feeCoefficient) || feeCoefficient < 0) {
    return { venue: "polyus", usable: false, theta: null, why: "Polymarket US fee coefficient is missing", source };
  }
  return { venue: "polyus", usable: true, theta: feeCoefficient, source };
}
