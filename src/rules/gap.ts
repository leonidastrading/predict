// RULES: the cross-venue gap desk's arithmetic. Two markets that are the same
// question can be bought on opposite sides, one on each venue, so that exactly
// one leg pays $1 whatever happens. The gap is real only if that $1 costs less
// than $1 after both venues' asks (the spreads) and both venues' fees.

import { r4 } from "@/lib/num";
import { marginalFee, orderFee, type FeeTerms, type FillPart } from "@/rules/fees";
import { asksFor, type BookView, type PaperFill, type Side } from "@/rules/fill";

export const GAP_RULES = {
  /** Smallest locked profit per contract, after both fees, that is worth a call. */
  minEdgePerContract: 0.01,
  /** Dollars across both legs, fees included, for the reference fill logged on a call. */
  referenceStake: 100,
  /** The two order books must be read within this many seconds of each other. */
  maxLegSkewSeconds: 30,
  /** Our probability for the question: the plain average of the two venues' mid prices. */
  consensus: "average of the two venues' YES mid prices",
} as const;

/** "same": YES on A and YES on B pay in the same world. "inverted": YES on A pays when NO on B pays. */
export type Polarity = "same" | "inverted";

/** The two ways to hold opposite outcomes across the venues. */
export function lockedDirections(polarity: Polarity): [Side, Side][] {
  return polarity === "same"
    ? [
        ["yes", "no"],
        ["no", "yes"],
      ]
    : [
        ["yes", "yes"],
        ["no", "no"],
      ];
}

/** YES mid price from a two-sided book, or null when either side is missing. */
export function midYes(book: BookView): number | null {
  const bid = book.yesBids[0]?.[0];
  const ask = book.yesAsks[0]?.[0];
  if (bid === undefined || ask === undefined) return null;
  return r4((bid + ask) / 2);
}

/**
 * Our probability that market A resolves YES: the average of A's mid and B's
 * mid expressed in A's terms. Null when either book is one-sided.
 */
export function consensusYesA(bookA: BookView, bookB: BookView, polarity: Polarity): number | null {
  const a = midYes(bookA);
  const b = midYes(bookB);
  if (a === null || b === null) return null;
  const bInATerms = polarity === "same" ? b : 1 - b;
  return r4((a + bInATerms) / 2);
}

export interface GapLeg {
  side: Side;
  book: BookView;
  terms: FeeTerms;
}

export interface LockedGap {
  contracts: number;
  legA: PaperFill;
  legB: PaperFill;
  /** Dollars paid for both legs, before fees. */
  cost: number;
  fees: number;
  /** What the pair pays at resolution if the two markets resolve the same way: $1 per contract. */
  payout: number;
  /** payout - cost - fees. */
  lockedProfit: number;
  edgePerContract: number;
  /** Contracts available on both sides at prices that still clear the minimum edge. */
  depthAvailable: number;
  limitedBy: "" | "depth" | "edge" | "stake too small";
}

export interface GapRequest {
  maxDollars?: number;
  maxContracts?: number;
  minEdge?: number;
}

function toFill(parts: FillPart[], terms: FeeTerms, depthAvailable: number, limitedBy: PaperFill["limitedBy"]): PaperFill {
  const contracts = parts.reduce((s, p) => s + p.qty, 0);
  const cost = parts.reduce((s, p) => s + p.price * p.qty, 0);
  return {
    contracts,
    avgPrice: contracts > 0 ? r4(cost / contracts) : null,
    cost: Math.round(cost * 1e6) / 1e6,
    fee: contracts > 0 ? orderFee(terms, parts).total : 0,
    parts,
    depthAvailable,
    limitedBy,
  };
}

function pushPart(parts: FillPart[], price: number, qty: number): void {
  const last = parts[parts.length - 1];
  if (last && Math.abs(last.price - price) < 1e-9) last.qty += qty;
  else parts.push({ price, qty });
}

/**
 * Walk both ask ladders together, taking matched quantities while one more
 * pair of contracts still locks at least the minimum edge after both fees.
 * Returns null when nothing qualifies.
 */
export function lockedGap(a: GapLeg, b: GapLeg, req: GapRequest = {}): LockedGap | null {
  if (!a.terms.usable || !b.terms.usable) return null;
  const minEdge = req.minEdge ?? GAP_RULES.minEdgePerContract;
  const asksA = asksFor(a.side, a.book).map(([p, q]) => [p, Math.floor(q + 1e-9)] as [number, number]);
  const asksB = asksFor(b.side, b.book).map(([p, q]) => [p, Math.floor(q + 1e-9)] as [number, number]);
  const budget = req.maxDollars ?? Number.POSITIVE_INFINITY;
  const maxContracts = req.maxContracts ?? Number.POSITIVE_INFINITY;

  // First pass: how much depth clears the minimum edge at all (ignoring caps).
  const marginal = (pa: number, pb: number) => 1 - pa - pb - marginalFee(a.terms, pa) - marginalFee(b.terms, pb);
  let depthAvailable = 0;
  {
    let i = 0;
    let j = 0;
    let ra = asksA[0]?.[1] ?? 0;
    let rb = asksB[0]?.[1] ?? 0;
    while (i < asksA.length && j < asksB.length) {
      if (ra <= 0) {
        i += 1;
        ra = asksA[i]?.[1] ?? 0;
        continue;
      }
      if (rb <= 0) {
        j += 1;
        rb = asksB[j]?.[1] ?? 0;
        continue;
      }
      if (marginal(asksA[i]![0], asksB[j]![0]) < minEdge - 1e-12) break;
      const q = Math.min(ra, rb);
      depthAvailable += q;
      ra -= q;
      rb -= q;
    }
  }
  if (depthAvailable <= 0) return null;

  const partsA: FillPart[] = [];
  const partsB: FillPart[] = [];
  let contracts = 0;
  let stopped: LockedGap["limitedBy"] = "";
  const spend = (pa: FillPart[], pb: FillPart[]) =>
    pa.reduce((s, p) => s + p.price * p.qty, 0) +
    pb.reduce((s, p) => s + p.price * p.qty, 0) +
    (pa.length ? orderFee(a.terms, pa).total : 0) +
    (pb.length ? orderFee(b.terms, pb).total : 0);
  const withExtra = (parts: FillPart[], price: number, qty: number) => {
    const copy = parts.map((p) => ({ ...p }));
    pushPart(copy, price, qty);
    return copy;
  };

  let i = 0;
  let j = 0;
  let ra = asksA[0]?.[1] ?? 0;
  let rb = asksB[0]?.[1] ?? 0;
  while (i < asksA.length && j < asksB.length) {
    if (ra <= 0) {
      i += 1;
      ra = asksA[i]?.[1] ?? 0;
      continue;
    }
    if (rb <= 0) {
      j += 1;
      rb = asksB[j]?.[1] ?? 0;
      continue;
    }
    const pa = asksA[i]![0];
    const pb = asksB[j]![0];
    if (marginal(pa, pb) < minEdge - 1e-12) {
      stopped = "edge";
      break;
    }
    const room = maxContracts - contracts;
    if (room <= 0) break;
    let q = Math.min(ra, rb, room);
    if (Number.isFinite(budget) && spend(withExtra(partsA, pa, q), withExtra(partsB, pb, q)) > budget + 1e-9) {
      let lo = 0;
      let hi = q;
      while (hi - lo > 1) {
        const mid = Math.floor((lo + hi) / 2);
        if (spend(withExtra(partsA, pa, mid), withExtra(partsB, pb, mid)) <= budget + 1e-9) lo = mid;
        else hi = mid;
      }
      q = lo;
      if (q > 0) {
        pushPart(partsA, pa, q);
        pushPart(partsB, pb, q);
        contracts += q;
      }
      stopped = contracts > 0 ? "" : "stake too small";
      break;
    }
    pushPart(partsA, pa, q);
    pushPart(partsB, pb, q);
    contracts += q;
    ra -= q;
    rb -= q;
  }
  if (contracts <= 0) return null;
  if (stopped === "" && contracts < maxContracts && !Number.isFinite(budget) && contracts >= depthAvailable) stopped = "depth";
  if (stopped === "" && Number.isFinite(budget) && contracts >= depthAvailable) {
    // The book ran out before the stake did, if one more pair would still have been affordable.
    const pa = partsA[partsA.length - 1]!.price;
    const pb = partsB[partsB.length - 1]!.price;
    if (spend(withExtra(partsA, pa, 1), withExtra(partsB, pb, 1)) <= budget + 1e-9) stopped = "depth";
  }

  const legA = toFill(partsA, a.terms, depthAvailable, stopped === "depth" ? "depth" : "");
  const legB = toFill(partsB, b.terms, depthAvailable, stopped === "depth" ? "depth" : "");
  const cost = Math.round((legA.cost + legB.cost) * 1e6) / 1e6;
  const fees = Math.round((legA.fee + legB.fee) * 1e6) / 1e6;
  const lockedProfit = Math.round((contracts - cost - fees) * 1e6) / 1e6;
  const edgePerContract = lockedProfit / contracts;
  // Fee rounding on a very small fill can eat the edge; then it is not a gap.
  if (edgePerContract < minEdge - 1e-9) return null;
  return {
    contracts,
    legA,
    legB,
    cost,
    fees,
    payout: contracts,
    lockedProfit,
    edgePerContract: r4(edgePerContract),
    depthAvailable,
    limitedBy: stopped,
  };
}

/** Try both ways of holding opposite outcomes; return the better one, if any. */
export function bestLockedGap(
  bookA: BookView,
  termsA: FeeTerms,
  bookB: BookView,
  termsB: FeeTerms,
  polarity: Polarity,
  req: GapRequest = {},
): { sideA: Side; sideB: Side; gap: LockedGap } | null {
  let best: { sideA: Side; sideB: Side; gap: LockedGap } | null = null;
  for (const [sideA, sideB] of lockedDirections(polarity)) {
    const gap = lockedGap({ side: sideA, book: bookA, terms: termsA }, { side: sideB, book: bookB, terms: termsB }, req);
    if (gap && (!best || gap.lockedProfit > best.gap.lockedProfit)) best = { sideA, sideB, gap };
  }
  return best;
}

/**
 * The raw gap before fees, for display: how far apart the two venues' prices
 * are for the same outcome (always shown, even when fees and spreads eat it).
 */
export function quotedGap(bookA: BookView, bookB: BookView, polarity: Polarity): number | null {
  const a = midYes(bookA);
  const b = midYes(bookB);
  if (a === null || b === null) return null;
  return r4(Math.abs(a - (polarity === "same" ? b : 1 - b)));
}
