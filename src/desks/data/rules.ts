// RULES (constants) for the data and forecasts desk: which public forecast
// answers which market, and the gates a call must pass. Constants only, so
// the rules version can include them without import cycles.

export const DATA_RULES = {
  /**
   * Which families may write calls. Inflation and jobs stopped 2026-12-16 at
   * the owner's word: both lost money betting against the market's price
   * (inflation: 42 calls scored, 26% right, Brier 0.142 against the market's
   * 0.076). Their estimates are still made and logged; they write no call
   * until a replay shows them beating the market and the owner turns them on.
   */
  makeCalls: { inflation: false, jobs: false, gdp: true },
  /** Smallest edge after fees, in dollars a contract, for a call. */
  minEdgePerContract: 0.05,
  /** Dollars the logged paper fill is sized for, fee included. */
  referenceStake: 100,
  /** Our probability is kept inside this range: a forecast's track record never proves certainty. */
  probFloor: 0.01,
  probCeil: 0.99,
  /** Fewest past releases needed before a nowcast's own track record is used. */
  minHistory: 60,
  /** Furthest ahead of the release a call may be made, in days. */
  maxDaysBeforeRelease: { inflation: 30, jobs: 12, gdp: 30 },
  /** No call is made on the scheduled release day (Eastern Time) or after it. */
  lastCallDay: "the day before the scheduled release, Eastern Time",
  /** A forecast is used only if its source was read without error this recently. */
  sourceMaxSilenceHours: 6,
  /** How often each source is read. */
  readEveryMinutes: {
    "clevelandfed.nowcast": 60,
    "chicagofed.cflmi": 30,
    "atlantafed.gdpnow": 30,
    // Added 2026-12-01: GDPNow's own track record, the NY Fed Staff Nowcast, and the
    // Atlanta Fed Market Probability Tracker (logged only).
    "atlantafed.gdpnow.history": 720,
    "nyfed.nowcast": 360,
    "atlantafed.mpt": 720,
    // Released figures (first releases) from FRED, once FRED_API_KEY is set in Vercel.
    "fred.releases": 360,
    // ALFRED first releases of the inflation figures, for the nowcast's track record.
    "alfred.inflation": 60,
  },
  /** A source whose last read failed is tried again after this many minutes (or its usual interval, if shorter). */
  retryFailedAfterMinutes: 30,
  /** GDP: fewest past quarters at the same distance before GDPNow's own track record is used. */
  gdpMinQuarters: 30,
  /** GDP: no call when GDPNow and the NY Fed Staff Nowcast for the quarter differ by more than this many points. */
  gdpNowcastsMaxGap: 1.0,
  /**
   * One call per view: a market already called is called again only when our
   * own estimate has moved by at least this much (or the side has changed),
   * and then at most once in this many minutes.
   */
  callAgainWhenEstimateMovesBy: 0.05,
  repeatEveryMinutes: 60,
  /** The agencies publish these figures to one decimal, and the markets settle on that figure. */
  step: 0.1,
} as const;

export type Family = keyof typeof DATA_RULES.maxDaysBeforeRelease;

/** Desk names: each family is scored on its own line. */
export const FAMILY_DESK: Record<Family, string> = {
  inflation: "data.inflation",
  jobs: "data.jobs",
  gdp: "data.gdp",
};

export interface IndicatorSpec {
  family: Family;
  /** The public forecast used for it. */
  source: keyof typeof DATA_RULES.readEveryMinutes;
  period: "month" | "quarter";
  /** Plain name for the reasons text. */
  name: string;
}

export const INDICATORS = {
  "us.cpi.mom": { family: "inflation", source: "clevelandfed.nowcast", period: "month", name: "CPI change over the month" },
  "us.cpi.yoy": { family: "inflation", source: "clevelandfed.nowcast", period: "month", name: "CPI change over twelve months" },
  "us.corecpi.mom": { family: "inflation", source: "clevelandfed.nowcast", period: "month", name: "core CPI change over the month" },
  "us.corecpi.yoy": { family: "inflation", source: "clevelandfed.nowcast", period: "month", name: "core CPI change over twelve months" },
  "us.corepce.mom": { family: "inflation", source: "clevelandfed.nowcast", period: "month", name: "core PCE price change over the month" },
  "us.unrate": { family: "jobs", source: "chicagofed.cflmi", period: "month", name: "unemployment rate" },
  "us.gdp.saar": { family: "gdp", source: "atlantafed.gdpnow", period: "quarter", name: "real GDP growth (annual rate)" },
} as const satisfies Record<string, IndicatorSpec>;

export type Indicator = keyof typeof INDICATORS;

/**
 * Kalshi series the desk reads, and what each measures. Each line was checked
 * against the series' own rules text on 2026-12-01. A series whose rules do
 * not say exactly which figure settles it is left out on purpose (KXPCEHEAD
 * does not say month over month or year over year).
 */
export const KALSHI_SERIES: Record<string, Indicator> = {
  KXCPI: "us.cpi.mom",
  KXECONSTATCPI: "us.cpi.mom",
  KXCPICORE: "us.corecpi.mom",
  KXECONSTATCPICORE: "us.corecpi.mom",
  KXCPIYOY: "us.cpi.yoy",
  KXECONSTATCPIYOY: "us.cpi.yoy",
  KXCPICOREYOY: "us.corecpi.yoy",
  KXECONSTATCORECPIYOY: "us.corecpi.yoy",
  KXPCECORE: "us.corepce.mom",
  KXU3: "us.unrate",
  KXECONSTATU3: "us.unrate",
  KXGDP: "us.gdp.saar",
};

/**
 * Polymarket US markets the desk reads, by the shape of their id. The date in
 * the id is the scheduled release day. Checked against the rules text of each
 * kind on 2026-12-01.
 */
export const POLYUS_SLUGS: { pattern: string; indicator: Indicator }[] = [
  { pattern: "^cpic-uscpi-[a-z]{3}-mom-(\\d{4}-\\d{2}-\\d{2})-", indicator: "us.cpi.mom" },
  { pattern: "^cpic-uscpi-[a-z]{3}-yoy-(\\d{4}-\\d{2}-\\d{2})-", indicator: "us.cpi.yoy" },
  { pattern: "^cpic-uscpicore-[a-z]{3}-mom-(\\d{4}-\\d{2}-\\d{2})-", indicator: "us.corecpi.mom" },
  { pattern: "^cpic-uscpicore-[a-z]{3}-yoy-(\\d{4}-\\d{2}-\\d{2})-", indicator: "us.corecpi.yoy" },
  { pattern: "^urc-usunemp-sa-[a-z]+-(\\d{4}-\\d{2}-\\d{2})-", indicator: "us.unrate" },
  { pattern: "^gdpc-us-saa-q[1-4]-(\\d{4}-\\d{2}-\\d{2})-", indicator: "us.gdp.saar" },
];

/**
 * GDPNow's own published track record: root-mean-square error of the nowcast
 * by days before the advance GDP release (2000:Q1 to 2013:Q4; Higgins 2014,
 * Atlanta Fed Working Paper 2014-7), copied from the chart on the GDPNow page
 * on 2026-12-01. Percentage points of annualised growth.
 */
export const GDPNOW_RMSE: [daysBefore: number, rmse: number][] = [
  [1, 1.15], [6, 1.15], [7, 1.16], [8, 1.16], [14, 1.16], [15, 1.17], [16, 1.17], [19, 1.17], [21, 1.17], [26, 1.16],
  [27, 1.16], [28, 1.22], [29, 1.25], [33, 1.26], [35, 1.38], [36, 1.36], [41, 1.36], [43, 1.38], [44, 1.4], [47, 1.36],
  [49, 1.39], [51, 1.42], [54, 1.43], [55, 1.6], [58, 1.65], [62, 1.86], [63, 1.85], [68, 1.8679], [69, 1.888],
  [70, 1.9539], [75, 1.9727], [76, 2.025], [77, 2.0448], [78, 2.0323], [82, 2.042], [83, 2.0341], [84, 2.1735],
  [85, 2.1963], [86, 2.2003],
];

/** Percentiles the Chicago Fed publishes, with the matching point on the standard bell curve. */
export const PERCENTILE_Z: Record<number, number> = { 16: -0.994458, 25: -0.67449, 50: 0, 75: 0.67449, 84: 0.994458 };
