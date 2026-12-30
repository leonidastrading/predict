// RULES (constants) for the AI odds log: a log-only test, approved by the
// owner on December 29, 2026 (ET). The AI gives its own odds on new markets
// without being shown the price, and the odds are stored beside the live
// price read just before. Nothing here writes a call or touches the paper
// book, so these constants are not part of the calls' rules version; every
// row carries its own fingerprint instead (ODDS_VERSION in prompt.ts).
//
// What counts as beating the market was fixed here before the first forecast.

export const ODDS_RULES = {
  /** Forecasts logged a day at most; the day's share of the AI cap can stop it sooner. */
  perDay: 20,
  /** Markets drawn a day; more than perDay, because some fail the live price check. */
  drawSize: 40,
  /** The day's draw is taken at the first run after this hour, Eastern Time. */
  afterHourET: 8,
  /** Only markets closing between these are drawn, so results arrive within weeks. */
  minHoursToClose: 12,
  maxDaysToClose: 14,
  /** Traded enough for its price to mean something: contracts in the last 24 hours, or on the watch list. */
  minVolume24h: 50,
  /** A logged two-sided price must be this recent to be drawn; the live book is read again before asking. */
  priceWithinHours: 7,
  /** The market's midpoint must be inside this range: outside it the answer is mostly known. */
  midRange: [0.05, 0.95],
  maxSpread: 0.05,
  /** One forecast per event, ever, so forty rungs of one release cannot count as forty forecasts. */
  oncePerEvent: true,
  /** Categories take turns, in an order set by hash; inside one, markets go by lowest hash. Anyone can redo it. */
  order: "sha256(odds|day|category) for the turn, sha256(odds|day|venue|market id) inside it, lowest first",
  /** The what-if bet: which side our odds would have bought at the live book, after fees. Worked out at once, never placed in the paper book. */
  whatIf: { minEdge: 0.05, stake: 100 },
  ai: {
    model: "claude-opus-5-6",
    effort: "medium",
    maxTokens: 8000,
    maxSearches: 3,
    timeoutMs: 120_000,
    /** Dollars set aside per forecast while it runs, so forecasts made side by side stay inside the cap. */
    reserveUsd: 0.6,
    rulesChars: 5000,
    /** Sites that show odds for the same kinds of events. The test is of the AI's own odds, so searches leave them out. */
    blockedDomains: [
      "kalshi.com", "polymarket.com", "polymarket.us", "predictit.org", "manifold.markets", "metaculus.com",
      "electionbettingodds.com", "oddschecker.com", "betfair.com", "smarkets.com", "covers.com",
    ],
  },
  /** Asked side by side in one wave. */
  waveSize: 4,
  score: {
    /**
     * A forecast is scored only once the close time known when it was made has
     * passed. Counting markets that settled early would favour ones that end
     * early on a YES.
     */
    when: "after the close time known at the forecast",
    minScored: 200,
    /** The interval is the wider of redrawing forecasts and redrawing closing days. */
    draws: 2000,
    /** The blend: this share of the AI's odds, the rest the market's price. Shown, never the verdict. */
    blendShare: 0.5,
  },
} as const;

export const ODDS_PURPOSE = "odds.forecast";
