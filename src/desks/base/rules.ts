// RULES (constants) for the baselines: three no-skill desks to measure the
// real desks against. None of them has a view. Each takes the market's own
// price as its probability, so its forecast score equals the market's by
// construction; what differs is which side it buys, and so what the spread
// and fees cost it. Constants only, so the rules version can include them.

export const BASE_RULES = {
  /** Markets sampled each day, from the watched markets tradable in Michigan. */
  sampleSize: 20,
  /** Only markets closing within this many days are sampled, so results arrive in weeks, not years. */
  maxDaysToClose: 30,
  minHoursToClose: 6,
  /** The day's sample is taken at the first run after this hour, Eastern Time. */
  afterHourET: 10,
  /** A market is sampled once: baselines buy and hold, they never call a market twice. */
  oncePerMarket: true,
  /** How the sample is drawn: by the hash of the day and the market id, lowest first. Anyone can redo it. */
  sampleOrder: "sha256(day|venue|market id), lowest first",
  /** Long-shot fade: a side priced at or below this is the long shot, and the baseline buys against it. */
  longShotAt: 0.15,
  /** Random pick: YES when the first hex digit of sha256(random|matched call id|venue|market id) is even, else NO. */
  randomSide: "first hex digit of sha256(random|matched call id|venue|market id): even = YES, odd = NO",
  /** Dollars the logged paper fill is sized for, fee included. */
  referenceStake: 100,
  /**
   * Only markets whose latest logged price, read within this many hours, has
   * both a bid and an ask are sampled (owner's decision, Dec 6, 2026).
   */
  twoSidedWithinHours: 3,
  /**
   * Random pick: called only when the market's YES midpoint is within this
   * range, so the coin flip is close to an even bet (owner's decision, Dec 6, 2026).
   */
  randomBand: [0.35, 0.65],
  /**
   * Random pick, matched to our own calls (owner's decision, Dec 8, 2026): it
   * no longer uses the daily sample. For each first call with a fill from our
   * own desks (not the cross-venue spread desk), it makes one random call on a
   * watched market in the same category whose time to close is between half
   * and twice the time our call had to its close, priced in the range above.
   * Among those it takes the lowest sha256(match|call id|venue|market id).
   * It tries on each run until the call is this many hours old.
   */
  randomMatch: { withinHours: 24, closeRatioLow: 0.5, closeRatioHigh: 2 },
  /**
   * No baseline call when its paper fill's average price would be more than
   * this many dollars a contract above the best price shown for that side
   * (owner's decision, Dec 6, 2026).
   */
  maxSlippage: 0.02,
} as const;

export const BASE_DESKS = {
  market: "base.market",
  longshot: "base.longshot",
  random: "base.random",
} as const;

/** Baselines are benchmarks: they are scored, but they never take a place in the paper book. */
export const isBaselineDesk = (desk: string) => desk.startsWith("base.");
