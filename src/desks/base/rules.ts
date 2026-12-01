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
  /** Random pick: YES when the first hex digit of sha256(random|day|venue|market id) is even, else NO. */
  randomSide: "first hex digit of sha256(random|day|venue|market id): even = YES, odd = NO",
  /** Dollars the logged paper fill is sized for, fee included. */
  referenceStake: 100,
} as const;

export const BASE_DESKS = {
  market: "base.market",
  longshot: "base.longshot",
  random: "base.random",
} as const;

/** Baselines are benchmarks: they are scored, but they never take a place in the paper book. */
export const isBaselineDesk = (desk: string) => desk.startsWith("base.");
