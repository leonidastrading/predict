// RULES (gates) for the cross-venue matching queue. Constants and pure
// arithmetic only, so the rules version can include them without import cycles.

export const PAIR_RULES = {
  /** Markets closing sooner than this are not matched (no time to act, and daily markets would each need a fresh check). */
  minHoursToClose: 48,
  /** How often the candidate search is re-run. */
  candidateRefreshMinutes: 60,
  /** A queued check that keeps failing is retried at most this often. */
  retryAfterMinutes: 30,
  /**
   * The careful check costs money and the daily cap limits how many run, so
   * the order matters. It only decides which pairs are checked first; every
   * queued pair is still checked.
   */
  carefulCheckOrder: "fewest failed attempts, then most room between the two venues' quoted prices, then closest text",
} as const;

export interface Quote {
  bid: number | null;
  ask: number | null;
}

/**
 * How much room the last quoted prices leave for a gap, before fees, in
 * dollars a contract. Whether the two markets line up the same way round or
 * opposite is not known until the careful check, so this takes the best
 * direction under each reading and keeps the smaller: one of the two readings
 * always looks like free money, and it is the wrong one.
 * Null when either market has no two-sided quote.
 */
export function quotedRoom(kalshi: Quote, polyus: Quote): number | null {
  const { bid: kb, ask: ka } = kalshi;
  const { bid: pb, ask: pa } = polyus;
  if (kb === null || ka === null || pb === null || pa === null) return null;
  // Same way round: YES here plus NO there pays $1. NO there costs 1 - its YES bid.
  const same = Math.max(pb - ka, kb - pa);
  // Opposite: YES on both pays $1, or NO on both does.
  const inverted = Math.max(1 - ka - pa, kb + pb - 1);
  return Math.round(Math.min(same, inverted) * 1e4) / 1e4;
}
