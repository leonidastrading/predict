// RULES (constants) for the weather part of the data and forecasts desk.
// Constants only, so the rules version can include them without import cycles.

export const WEATHER_RULES = {
  desk: "data.weather",
  /**
   * Calls stopped on 2026-12-14 at the owner's word. Calls made Dec 9-14 lost
   * about 30% before fees, worse than the matched random pick: the estimate's
   * chances did not track what happened, while the market's prices did. The
   * desk keeps reading forecasts and reports, and still works out its
   * estimates, but writes no call until a rebuilt estimate has beaten the
   * market's prices on the days already logged and the owner turns calls on.
   */
  makeCalls: false,
  /** Smallest edge after fees, in dollars a contract, for a call. */
  minEdgePerContract: 0.05,
  referenceStake: 100,
  /**
   * The National Weather Service gives one number, not a spread. How wide the
   * spread around it should be is measured, not assumed: from this tool's own
   * log of its forecasts against the readings later reported. No call is made
   * until this many forecast-and-reading pairs exist for the kind of reading
   * (highs and lows are measured separately, all stations together).
   */
  minHistory: 150,
  /**
   * The estimate (second version, 2026-12-14; see src/desks/data/weatherModel.ts):
   * the forecast is the average of the Weather Service forecast and the
   * ensemble's middle value; each station's own lean is its average past miss,
   * pulled toward zero as if it had `leanPriorDays` more days of no miss; the
   * spread is every station's misses with its own lean taken out.
   */
  estimate: {
    version: "wx.v2",
    leanPriorDays: 5,
    /** Days of this station's own misses needed before it gets an estimate. */
    minStationDays: 7,
    /** Misses on record, all stations together, needed for the spread. */
    minAllDays: 150,
  },
  /** Past misses are measured on the forecast as it stood the same number of hours before its day began. */
  errorLead: "same whole hours before local midnight",
  /** Calls are made only for days that have not begun (station local time), and begin within this many hours. */
  maxLeadHours: 36,
  /** How often each station's forecast, and its climate reports, are read (minutes). */
  readEveryMinutes: 60,
  reportsEveryMinutes: 120,
  /** A forecast is used only if its station was read without error this recently. */
  sourceMaxSilenceHours: 6,
  /** Temperatures are reported in whole degrees Fahrenheit. */
  step: 1,
  /** The Open-Meteo ensemble is used only with at least this many members for the day. */
  minEnsembleMembers: 20,
  callAgainWhenEstimateMovesBy: 0.05,
  repeatEveryMinutes: 60,
  /** Kalshi's daily temperature series, and where its rules name the station. */
  kalshiSeries: "^KX(HIGH|LOWT)[A-Z]{2,6}$",
  kalshiStation: "\\(CLI([A-Z]{3})\\)",
  /** Polymarket US's daily temperature markets: station code, high or low, and the day, in the id. */
  polyusSlug: "^tc-temp-[a-z]{3}(high|low)-(\\d{4}-\\d{2}-\\d{2})-",
  polyusStation: "\\((K[A-Z]{3})\\)",
  /** Forecast days kept for each station: today and this many days after. */
  daysAhead: 3,
} as const;
