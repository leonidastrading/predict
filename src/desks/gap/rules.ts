// RULES (gates) for the cross-venue matching queue. Constants only, so the
// rules version can include them without import cycles.

export const PAIR_RULES = {
  /** Markets closing sooner than this are not matched (no time to act, and daily markets would each need a fresh check). */
  minHoursToClose: 48,
  /** How often the candidate search is re-run. */
  candidateRefreshMinutes: 60,
  /** A queued check that keeps failing is retried at most this often. */
  retryAfterMinutes: 30,
} as const;
