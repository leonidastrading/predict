// RULES: paper fills. A paper buy is filled at the asks shown in a logged
// order-book snapshot, level by level, and never for more than the depth
// actually shown. Nothing here can see any data other than the snapshot it is
// handed, so a fill cannot use information from after the call.

import { r4 } from "@/lib/num";
import { marginalFee, orderFee, type FeeTerms, type FillPart } from "@/rules/fees";
import type { Level } from "@/venues/types";

export type Side = "yes" | "no";

/** The YES-side book as logged: bids best (highest) first, asks best (lowest) first. */
export interface BookView {
  yesBids: Level[];
  yesAsks: Level[];
}

export const FILL_RULES = {
  /** Paper fills use whole contracts. */
  wholeContracts: true,
  /** Prices outside this range are not traded on paper (no real edge at the extremes). */
  minPrice: 0.01,
  maxPrice: 0.99,
} as const;

/**
 * The asks a buyer of `side` faces, cheapest first. Both venues quote one YES
 * book: a YES bid at p is the same resting interest as a NO ask at 1 - p.
 */
export function asksFor(side: Side, book: BookView): Level[] {
  const raw: Level[] = side === "yes" ? book.yesAsks : book.yesBids.map(([p, q]) => [r4(1 - p), q] as Level);
  return raw
    .filter(([p, q]) => p >= FILL_RULES.minPrice && p <= FILL_RULES.maxPrice && q > 0)
    .sort((a, b) => a[0] - b[0]);
}

/** Best bid a seller of `side` would get (used for the market's two-sided price). */
export function bestBidFor(side: Side, book: BookView): number | null {
  if (side === "yes") return book.yesBids[0]?.[0] ?? null;
  const a = book.yesAsks[0]?.[0];
  return a === undefined ? null : r4(1 - a);
}

export interface PaperFill {
  /** Contracts bought. 0 means no fill was possible. */
  contracts: number;
  /** Average price paid per contract, or null with no fill. */
  avgPrice: number | null;
  /** Dollars paid for the contracts, before the fee. */
  cost: number;
  /** The venue's fee for the order, dollars. */
  fee: number;
  /** The price levels consumed, cheapest first. */
  parts: FillPart[];
  /** Contracts available at acceptable prices in the snapshot (the depth shown). */
  depthAvailable: number;
  /** Why the fill is smaller than asked, or impossible. Empty when filled as asked. */
  limitedBy: "" | "depth" | "price limit" | "no asks shown" | "fee not known" | "stake too small";
}

export interface BuyRequest {
  /** Spend at most this many dollars including the fee. */
  maxDollars?: number;
  /** Buy at most this many contracts. */
  maxContracts?: number;
  /** Never pay more than this per contract (before the fee). */
  limitPrice?: number;
}

const floorQty = (q: number) => (FILL_RULES.wholeContracts ? Math.floor(q + 1e-9) : q);

/**
 * Buy `side` on paper from one snapshot. Takes the cheapest asks first and
 * stops at the price limit, the depth shown, the contract cap or the dollar
 * cap (which includes the fee), whichever comes first.
 */
export function paperBuy(side: Side, book: BookView, terms: FeeTerms, req: BuyRequest): PaperFill {
  const none = (limitedBy: PaperFill["limitedBy"], depthAvailable = 0): PaperFill => ({
    contracts: 0,
    avgPrice: null,
    cost: 0,
    fee: 0,
    parts: [],
    depthAvailable,
    limitedBy,
  });
  if (!terms.usable) return none("fee not known");
  const asks = asksFor(side, book);
  if (asks.length === 0) return none("no asks shown");
  const eligible = asks.filter(([p]) => req.limitPrice === undefined || p <= req.limitPrice + 1e-9);
  if (eligible.length === 0) return none("price limit");
  const depthAvailable = eligible.reduce((s, [, q]) => s + floorQty(q), 0);
  const moreBeyondLimit = eligible.length < asks.length;

  const maxContracts = req.maxContracts ?? Number.POSITIVE_INFINITY;
  const budget = req.maxDollars ?? Number.POSITIVE_INFINITY;
  const hasBudget = Number.isFinite(budget);
  const parts: FillPart[] = [];
  let contracts = 0;
  let cost = 0;
  let budgetStopped = false;

  const fits = (price: number, qty: number) =>
    cost + price * qty + orderFee(terms, [...parts, { price, qty }]).total <= budget + 1e-9;

  for (const [price, shown] of eligible) {
    const room = maxContracts - contracts;
    if (room <= 0) break;
    let take = Math.min(floorQty(shown), room);
    if (take <= 0) continue;
    if (hasBudget && !fits(price, take)) {
      // Largest whole quantity at this level that still fits the budget with its fee.
      let lo = 0;
      let hi = take;
      while (hi - lo > 1) {
        const mid = Math.floor((lo + hi) / 2);
        if (fits(price, mid)) lo = mid;
        else hi = mid;
      }
      take = lo;
      budgetStopped = true;
    }
    if (take > 0) {
      parts.push({ price, qty: take });
      contracts += take;
      cost += price * take;
    }
    if (budgetStopped) break;
  }

  if (contracts <= 0) return none(budgetStopped ? "stake too small" : "depth", depthAvailable);
  const fee = orderFee(terms, parts).total;

  let limitedBy: PaperFill["limitedBy"] = "";
  const hitContractCap = contracts >= maxContracts - 1e-9;
  if (!hitContractCap && !budgetStopped) {
    // The eligible depth ran out. If the budget could not have bought one more
    // contract anyway, the request was met; otherwise the book limited us.
    const last = parts[parts.length - 1]!.price;
    const affordOneMore = !hasBudget || fits(last, 1);
    if (affordOneMore) limitedBy = moreBeyondLimit ? "price limit" : "depth";
  }
  return {
    contracts,
    avgPrice: r4(cost / contracts),
    cost: Math.round(cost * 1e6) / 1e6,
    fee,
    parts,
    depthAvailable,
    limitedBy,
  };
}

/**
 * The bids a seller of `side` faces, best (highest) first. A NO bid at p is
 * the same resting interest as a YES ask at 1 - p.
 */
export function bidsFor(side: Side, book: BookView): Level[] {
  const raw: Level[] = side === "yes" ? book.yesBids : book.yesAsks.map(([p, q]) => [r4(1 - p), q] as Level);
  return raw.filter(([p, q]) => p > 0 && p < 1 && q > 0).sort((a, b) => b[0] - a[0]);
}

export interface PaperSale {
  /** Contracts we wanted to sell. */
  wanted: number;
  /** Contracts the bids shown could take. */
  sold: number;
  /** Average price received per contract, or null when nothing could be sold. */
  avgPrice: number | null;
  /** Dollars received before the fee. */
  proceeds: number;
  /** The venue's fee for the sale, dollars (worked out with the same formula as a buy). */
  fee: number;
  parts: FillPart[];
}

/**
 * Sell `contracts` of `side` on paper into one snapshot's bids, best first,
 * never for more than the depth shown. Used only after the fact, to show what
 * selling early would have brought; it never makes or changes a call.
 */
export function paperSell(side: Side, book: BookView, terms: FeeTerms, contracts: number): PaperSale {
  const parts: FillPart[] = [];
  let sold = 0;
  let proceeds = 0;
  for (const [price, shown] of bidsFor(side, book)) {
    const take = Math.min(floorQty(shown), contracts - sold);
    if (take <= 0) break;
    parts.push({ price, qty: take });
    sold += take;
    proceeds += price * take;
  }
  const fee = sold > 0 && terms.usable && terms.theta !== null ? orderFee(terms, parts).total : 0;
  return {
    wanted: contracts,
    sold,
    avgPrice: sold > 0 ? r4(proceeds / sold) : null,
    proceeds: Math.round(proceeds * 1e6) / 1e6,
    fee,
    parts,
  };
}

/**
 * The highest price worth paying for `side` given our probability that the
 * side wins and the smallest edge we accept per contract after the fee.
 * Scans in one-tenth-of-a-cent steps; returns null when no price qualifies.
 */
export function limitPriceFor(ourProbOfSide: number, minEdge: number, terms: FeeTerms): number | null {
  if (!terms.usable) return null;
  let best: number | null = null;
  for (let milli = Math.round(FILL_RULES.minPrice * 1000); milli <= Math.round(FILL_RULES.maxPrice * 1000); milli++) {
    const price = milli / 1000;
    if (ourProbOfSide - price - marginalFee(terms, price) >= minEdge - 1e-12) best = price;
    else if (best !== null) break; // edge falls as the price rises
  }
  return best;
}

/** Edge per contract after the fee, for a filled order: what we think it is worth minus what it cost. */
export function edgeAfterFees(ourProbOfSide: number, fill: PaperFill): number | null {
  if (fill.contracts <= 0) return null;
  return r4(ourProbOfSide - (fill.cost + fill.fee) / fill.contracts);
}
