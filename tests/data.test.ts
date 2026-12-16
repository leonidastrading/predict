import { readFileSync } from "node:fs";
import { openXlsx } from "@/lib/xlsx";
import { gdpNowErrorsByDays, parseGdpNowHistory } from "@/sources/fedfiles";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

// The data and forecasts desk and the baselines, against a real Postgres and
// the sources' real responses saved on 2026-12-01 (no network).
process.env.DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? "postgres://predict:predict@localhost:5432/predict_test";

const { closePool, ensureMigrated, getPool, q, resetForTests } = await import("@/lib/db");
const { saveCatalogue, saveResolution, saveSnapshots } = await import("@/lib/store");
const { DEFAULT_SETTINGS } = await import("@/lib/settings");
const { currentForecasts, latestForecast, saveActual, saveForecast } = await import("@/lib/forecasts");
const { buildLedger } = await import("@/lib/ledger");
const { etDay } = await import("@/lib/time");
const { kalshiFeeTerms, polyusFeeTerms } = await import("@/rules/fees");
const { rulesManifest } = await import("@/rules/version");
const { addDays, daysBetween, errorSample, liveNowcasts, parseNowcastFile } = await import("@/sources/clevelandfed");
const { crossCheck, csvFields, parseCflmi, parseCflmiTable } = await import("@/sources/chicagofed");
const { parseGdpNowFeed } = await import("@/sources/gdpnow");
const { cdfFromPercentiles, gdpNowRmse, normalCdf, probFromError, probFromPercentiles, probFromTrackRecord } = await import("@/desks/data/model");
const { DATA_RULES } = await import("@/desks/data/rules");
const { monthsNamed, termsFor } = await import("@/desks/data/terms");
const { CALLS_STOPPED, clevelandForecasts, estimate, loadDataMarkets, periodLabel, readSources, scanData } = await import("@/desks/data/desk");
const { chooseSide, setLiveReaderForTests, takeSide, writeSingleCall } = await import("@/desks/single");
const { callBaselines, callMatchedRandom, baselineUniverse, drawSample, fadeSide, inRandomBand, matchSources, matchWindow, pickMatch, randomSide, tooMuchSlippage } = await import("@/desks/base/desk");
const { BASE_DESKS, BASE_RULES } = await import("@/desks/base/rules");
const { baselinesJob } = await import("@/jobs/base");
const { runJob } = await import("@/jobs/runner");
import type { TermsMarket } from "@/desks/data/terms";
import type { LiveBooks, Target } from "@/desks/single";
import type { CatalogueRecord, Snapshot } from "@/venues/types";

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
const MONTH_FILE = JSON.parse(fixture("clevelandfed-nowcast-month.json")) as unknown;
const YEAR_FILE = JSON.parse(fixture("clevelandfed-nowcast-year.json")) as unknown;
const CFLMI = JSON.parse(fixture("chicagofed-cflmi.json")) as unknown;
const CFLMI_TABLE = fixture("chicagofed-cflmi-table.csv");
const GDP_FEED = fixture("atlantafed-gdpnow.rss");

beforeAll(async () => {
  await resetForTests();
  await ensureMigrated();
});
beforeEach(async () => {
  await getPool().query(
    `TRUNCATE call_notes, calls, rule_versions, forecasts, actuals, snapshot_passes, settings, settings_log, source_health,
       source_events, job_state, job_runs, markets, market_versions, price_snapshots, resolutions, series_versions,
       event_fee_changes RESTART IDENTITY CASCADE`,
  );
  setLiveReaderForTests(null);
});
afterAll(async () => {
  setLiveReaderForTests(null);
  await closePool();
});

const policy = DEFAULT_SETTINGS.mi_policy;

// ---- the sources, as they really answer ----

describe("Cleveland Fed nowcast file", () => {
  const months = parseNowcastFile(MONTH_FILE);

  it("reads each reference month's daily nowcast and the published figure on its release day", () => {
    expect(months.map((m) => m.month)).toEqual(["2026-04", "2026-05", "2026-06", "2026-07", "2026-08", "2026-09", "2026-10", "2026-11"]);
    const oct = months.find((m) => m.month === "2026-10")!;
    // October's CPI was published on November 10; the nowcast the day before stood at about 0.24.
    expect(oct.actual.cpi).toEqual({ day: "2026-11-10", value: expect.closeTo(0.35, 2) });
    expect(oct.nowcast.cpi.at(-1)).toEqual({ day: "2026-11-09", value: expect.closeTo(0.2421, 4) });
    expect(oct.actual.pce!.day).toBe("2026-11-25");
    // Day labels that run into the next month keep the right year.
    expect(oct.nowcast.pce.at(-1)!.day).toBe("2026-11-24");
  });

  it("gives the live nowcast only for months with no published figure yet", () => {
    expect(liveNowcasts(months, "cpi")).toEqual([{ month: "2026-11", value: expect.closeTo(-0.00097, 5), asOf: "2026-11-30", updated: "2026-11-30 00:00" }]);
    expect(liveNowcasts(months, "corecpi")[0]!.value).toBeCloseTo(0.2111, 4);
    // A month whose release never came (its nowcast simply stopped) is not treated as live for ever.
    expect(liveNowcasts(months, "cpi", "2026-12-01")).toHaveLength(1);
    expect(liveNowcasts(months, "cpi", "2027-03-01")).toHaveLength(0);
  });

  it("measures past misses at the same distance from the release, from published months only", () => {
    const final = errorSample(months, "cpi", 1);
    expect(final).toHaveLength(7); // April to October; November is not out, so it cannot be in the sample
    expect(final.at(-1)).toBeCloseTo(0.35 - 0.2421, 3);
    // Thirty days out, the nowcast used is an older one, so the miss differs.
    const early = errorSample(months, "cpi", 30);
    expect(early.length).toBeGreaterThanOrEqual(5);
    expect(early.at(-1)).not.toBeCloseTo(final.at(-1)!, 3);
    // The nowcast used is never from the release day or after it.
    expect(errorSample(months, "cpi", 0)).toEqual(final);
    expect(daysBetween("2026-12-01", "2026-12-10")).toBe(9);
    expect(addDays("2026-12-01", -1)).toBe("2026-11-30");
  });

  it("fails loudly when the file is not in the shape that was checked", () => {
    expect(() => parseNowcastFile({})).toThrow(/expected a list of charts/);
    expect(() => parseNowcastFile([{ chart: { subcaption: "November" } }])).toThrow(/no reference month/);
    const broken = structuredClone(MONTH_FILE) as { dataset: { data: unknown[] }[] }[];
    broken[0]!.dataset[0]!.data.pop();
    expect(() => parseNowcastFile(broken)).toThrow(/does not line up/);
  });

  it("the year-over-year file has the same shape", () => {
    const y = parseNowcastFile(YEAR_FILE);
    expect(liveNowcasts(y, "cpi")[0]!.month).toBe("2026-11");
    expect(errorSample(y, "corecpi", 1)).toHaveLength(7);
  });
});

describe("Chicago Fed and Atlanta Fed", () => {
  it("reads the unemployment forecast's percentiles and checks them against the estimate table", () => {
    const f = parseCflmi(CFLMI);
    expect(f).toMatchObject({ month: "2026-11", referenceWeek: "2026-11-07", release: "advance" });
    expect(f.quantiles).toEqual({ 16: 4.02, 25: 4.08, 50: 4.16, 75: 4.25, 84: 4.3 });
    const t = parseCflmiTable(CFLMI_TABLE);
    expect(t).toEqual({ release: "advance", month: "2026-11", forecast: 4.16 });
    expect(crossCheck(f, t)).toBe(f);
    expect(() => crossCheck(f, { ...t, month: "2026-10" })).toThrow(/disagree/);
    expect(() => crossCheck(f, { ...t, forecast: 4.3 })).toThrow(/disagree/);
    expect(() => parseCflmi({ series: [] })).toThrow(/forecast series is missing/);
    expect(() => parseCflmiTable("a,b\n1,2")).toThrow(/column/);
  });

  it("reads the estimate table with its fields in double quotes (as published from 2026-12-06)", () => {
    expect(parseCflmiTable(fixture("chicagofed-cflmi-table-quoted.csv"))).toEqual({ release: "final", month: "2026-11", forecast: 4.11 });
    expect(csvFields('"a ""b""",2026-11-07, "c,d" ')).toEqual(['a "b"', "2026-11-07", "c,d"]);
  });

  it("prefers the final forecast over the advance one for the same week", () => {
    const file = structuredClone(CFLMI) as { series: { source_id: string; observations: [string, string | null][] }[] };
    const finals: Record<string, string> = { 16: "4.10", 25: "4.15", 50: "4.21", 75: "4.27", 84: "4.31" };
    for (const s of file.series) {
      const m = /^CFLMIFORECASTFIN(\d+)$/.exec(s.source_id);
      if (m) s.observations[s.observations.length - 1] = ["2026-11-07", finals[m[1]!]!];
    }
    expect(parseCflmi(file)).toMatchObject({ release: "final", quantiles: { 50: 4.21 } });
  });

  it("reads the newest GDPNow update from the feed", () => {
    const g = parseGdpNowFeed(GDP_FEED);
    expect(g).toMatchObject({ quarter: "2026Q4", value: 2.9, asOfText: "November 25" });
    expect(g.published.toISOString()).toBe("2026-11-25T16:34:00.000Z");
    expect(() => parseGdpNowFeed("<rss></rss>")).toThrow(/no items/);
    expect(() => parseGdpNowFeed("<item><description>Nothing here</description><pubDate>Wed, 25 Nov 2026 11:34:00 EST</pubDate></item>")).toThrow(/expected sentence/);
  });
});

// ---- from forecast to probability ----

describe("turning a forecast into a probability", () => {
  it("track record: counts how often past misses would land the published figure in range", () => {
    // Nowcast 0.00; past misses put the published (one-decimal) figure at -0.2, -0.1, 0.0, 0.1, 0.2.
    const r = probFromTrackRecord(0, [-0.2, -0.06, 0.04, 0.06, 0.2], { lo: 0.1, hi: null });
    expect(r).toMatchObject({ hits: 2, n: 5 });
    expect(r.p).toBeCloseTo(3 / 7, 6); // one added to the hits, two to the total
    expect(probFromTrackRecord(0, [-0.2, -0.06, 0.04, 0.06, 0.2], { lo: 0, hi: 0 }).hits).toBe(1);
    // A short or one-sided record never gives certainty.
    expect(probFromTrackRecord(5, [0, 0, 0], { lo: 0.1, hi: null }).p).toBe(0.8);
    expect(probFromTrackRecord(5, new Array(500).fill(0), { lo: 0.1, hi: null }).p).toBe(DATA_RULES.probCeil);
  });

  it("percentiles: reads the bell curve through the published percentiles", () => {
    const qs = { 16: 4.02, 25: 4.08, 50: 4.16, 75: 4.25, 84: 4.3 };
    expect(cdfFromPercentiles(qs, 4.16)).toBeCloseTo(0.5, 4);
    expect(cdfFromPercentiles(qs, 4.25)).toBeCloseTo(0.75, 3);
    expect(cdfFromPercentiles(qs, 4.02)).toBeCloseTo(0.16, 3);
    // "Above 4.2%" on a one-decimal figure means 4.3 or more, which is 4.25 or more before rounding: the 75th percentile.
    expect(probFromPercentiles(qs, { lo: 4.3, hi: null })).toBeCloseTo(0.25, 3);
    // The Chicago Fed's own published chance of a rise of 0.2 points or more from 4.1% is 24.8%.
    expect(Math.abs(probFromPercentiles(qs, { lo: 4.3, hi: null }) - 0.248)).toBeLessThan(0.01);
    // All the one-decimal outcomes together are certain.
    let total = 0;
    for (let x = 3.0; x < 5.45; x += 0.1) total += cdfFromPercentiles(qs, x + 0.05) - cdfFromPercentiles(qs, x - 0.05);
    expect(total).toBeCloseTo(1, 3);
    expect(normalCdf(0)).toBeCloseTo(0.5, 6);
    expect(normalCdf(1.96)).toBeCloseTo(0.975, 4);
  });

  it("published error: a bell curve as wide as GDPNow's own track record at that distance", () => {
    expect(gdpNowRmse(58)).toBeCloseTo(1.65, 6);
    expect(DATA_RULES.maxDaysBeforeRelease.gdp).toBe(30);
    expect(gdpNowRmse(60)).toBeCloseTo(1.65 + 0.5 * (1.86 - 1.65), 6);
    expect(gdpNowRmse(0)).toBeNull();
    expect(gdpNowRmse(120)).toBeNull();
    // Nowcast 2.9 with a typical miss of 1.65: "above 2.0%" needs 2.05 or more before rounding.
    expect(probFromError(2.9, 1.65, { lo: 2.1, hi: null })).toBeCloseTo(normalCdf((2.9 - 2.05) / 1.65), 6);
    expect(probFromError(2.9, 1.65, { lo: 2.9, hi: 2.9 })).toBeCloseTo(normalCdf(0.05 / 1.65) - normalCdf(-0.05 / 1.65), 6);
  });
});

// ---- reading a market's terms ----

const kalshi = (over: Partial<TermsMarket> & { strike?: Record<string, unknown> }): TermsMarket => ({
  venue: "kalshi", marketId: "KXCPI-26NOV-T0.2", seriesId: "KXCPI", title: "Will CPI rise more than 0.2% in November 2026?",
  subtitle: "Above 0.2%", rulesPrimary: "If the Consumer Price Index (CPI) increases by more than 0.2% (single-decimal) in November 2026, then the market resolves to Yes.",
  closeTime: new Date("2026-12-10T13:29:00Z"), raw: { market: { strike_type: "greater", floor_strike: 0.2, ...over.strike } }, ...over,
});
const poly = (over: Partial<TermsMarket> = {}): TermsMarket => ({
  venue: "polyus", marketId: "cpic-uscpi-nov-mom-2026-12-10-gt0pt2pct", seriesId: null, title: "CPI MoM in November: Above 0.2%", subtitle: null,
  rulesPrimary:
    "This market will settle to Yes if the one-month percent change in the seasonally adjusted Consumer Price Index for All Urban Consumers (CPI MoM) for November 2026 is above 0.2%. Outcome sourced from BLS.\n\nSettlement is based on the Consumer Price Index release published by the Bureau of Labor Statistics (BLS), currently scheduled for release on December 10, 2026.",
  closeTime: new Date("2026-12-25T04:00:00Z"), raw: { question: "CPI MoM in November", title: "Above 0.2%" }, ...over,
});

describe("reading a market's terms", () => {
  it("reads the figure, the month, the range and the release day on both venues", () => {
    const k = termsFor(kalshi({}));
    expect(k).toEqual({
      ok: true,
      terms: { indicator: "us.cpi.mom", family: "inflation", period: "2026-11", subject: "us.cpi.mom:2026-11", range: { lo: 0.3, hi: null }, releaseDay: "2026-12-10", needs: "0.3% or higher" },
    });
    const p = termsFor(poly());
    expect(p).toMatchObject({ ok: true, terms: { subject: "us.cpi.mom:2026-11", range: { lo: 0.3, hi: null }, releaseDay: "2026-12-10" } });
    // A release day in a sentence is not mistaken for the month the figure is for.
    expect(monthsNamed("for November 2026 ... scheduled for release on December 10, 2026")).toEqual(["2026-11"]);
    expect(monthsNamed("in Nov 2026")).toEqual(["2026-11"]);
  });

  it("reads exact-value markets, negative thresholds, unemployment and GDP", () => {
    const exact = termsFor(kalshi({ seriesId: "KXECONSTATCPI", subtitle: "Exactly -0.1%", rulesPrimary: "If the CPI month-over-month is exactly -0.1% in Nov 2026, then the market resolves to Yes.", strike: { strike_type: "custom", floor_strike: undefined } }));
    expect(exact).toMatchObject({ ok: true, terms: { range: { lo: -0.1, hi: -0.1 }, needs: "exactly -0.1%" } });
    const between = termsFor(kalshi({ seriesId: "KXECONSTATCPI", subtitle: "Exactly 0.3%", closeTime: new Date("2027-01-13T13:29:00Z"), rulesPrimary: "If the CPI month-over-month for Dec 2026 is exactly 0.3%, then the market resolves to Yes.", strike: { strike_type: "between", floor_strike: 0.3, cap_strike: 0.3 } }));
    expect(between).toMatchObject({ ok: true, terms: { period: "2026-12", range: { lo: 0.3, hi: 0.3 }, releaseDay: "2027-01-13" } });
    const neg = termsFor(kalshi({ subtitle: "Above -0.1%", strike: { floor_strike: -0.1 } }));
    expect(neg).toMatchObject({ ok: true, terms: { range: { lo: 0, hi: null }, needs: "0.0% or higher" } });
    const u3 = termsFor(poly({ marketId: "urc-usunemp-sa-november-2026-12-04-gt4pt2pct", rulesPrimary: "... (U-3) reported by the Bureau of Labor Statistics (BLS) in the Employment Situation Report for November 2026 is above 4.2%.", raw: { title: "Above 4.2%" } }));
    expect(u3).toMatchObject({ ok: true, terms: { indicator: "us.unrate", family: "jobs", range: { lo: 4.3, hi: null }, releaseDay: "2026-12-04" } });
    const gdp = termsFor(kalshi({ seriesId: "KXGDP", marketId: "KXGDP-27JAN28-T2.0", title: "Will **real GDP** increase by more than 2.0% in Q4 2026?", subtitle: "Above 2.0%", rulesPrimary: "If real GDP (as measured by the BEA's seasonally adjusted and annualized Advance Estimate) increases by more than 2.0, then the market resolves to Yes.", closeTime: new Date("2027-01-28T13:29:00Z"), strike: { floor_strike: 2 } }));
    expect(gdp).toMatchObject({ ok: true, terms: { indicator: "us.gdp.saar", period: "2026Q4", subject: "us.gdp.saar:2026Q4", range: { lo: 2.1, hi: null }, releaseDay: "2027-01-28" } });
  });

  it("skips a market, with the reason, rather than guess", () => {
    expect(termsFor(kalshi({ seriesId: "KXPCEHEAD" }))).toBeNull(); // rules do not say which change: not a series the desk reads
    expect(termsFor(poly({ marketId: "some-other-market" }))).toBeNull();
    expect(termsFor(kalshi({ subtitle: "Above 0.3%" }))).toEqual({ ok: false, skip: "the label and the venue's strike do not agree" });
    expect(termsFor(kalshi({ subtitle: "0.2% to 0.3%" }))).toMatchObject({ ok: false, skip: expect.stringMatching(/not one this desk reads/) });
    expect(termsFor(kalshi({ strike: { strike_type: "structured" } }))).toMatchObject({ ok: false, skip: expect.stringMatching(/strike type/) });
    expect(termsFor(kalshi({ rulesPrimary: "more than 0.2% in November 2026, or in December 2026" }))).toEqual({ ok: false, skip: "the rules do not name exactly one month or quarter" });
    expect(termsFor(kalshi({ closeTime: null }))).toEqual({ ok: false, skip: "no scheduled release day" });
    expect(termsFor(kalshi({ closeTime: new Date("2026-11-10T13:29:00Z") }))).toEqual({ ok: false, skip: "the release day does not fit the period named" });
    expect(termsFor(poly({ raw: { title: "Below 0.2%" } }))).toMatchObject({ ok: false, skip: expect.stringMatching(/not one this desk reads/) });
  });
});

// ---- the desk end to end ----

const record = (m: TermsMarket, feeMultiplier = 1): CatalogueRecord => ({
  venue: m.venue, marketId: m.marketId, eventId: m.venue === "kalshi" ? "KXCPI-26NOV" : null, seriesId: m.seriesId, title: m.title,
  subtitle: m.subtitle, rulesPrimary: m.rulesPrimary, rulesSecondary: null, settlementSources: null, contractTermsUrl: null,
  venueCategory: m.venue === "kalshi" ? "Economics" : "finance", openTime: null, closeTime: m.closeTime!.toISOString(),
  expectedResolveTime: m.closeTime!.toISOString(), latestResolveTime: null, status: m.venue === "kalshi" ? "active" : "MARKET_STATUS_OPEN",
  feeSchedule: m.venue === "kalshi"
    ? { model: "quadratic", venueFeeType: "quadratic", coefficient: null, multiplier: feeMultiplier, source: "test" }
    : { model: "quadratic", venueFeeType: "theta", coefficient: 0.11, multiplier: null, source: "test" },
  url: null, raw: m.raw,
});
const snap = (t: Target, bid: number, ask: number, readAt = new Date(), size = 500): Snapshot => ({
  venue: t.venue, marketId: t.marketId, readAt, source: "book", yesBid: bid, yesAsk: ask, noBid: 1 - ask, noAsk: 1 - bid, lastPrice: bid,
  yesBidSize: size, yesAskSize: size, yesBids: [[bid, size]], yesAsks: [[ask, size]], volume: 1000, volume24h: 100, openInterest: 10, status: "open",
});
/** A stand-in for the venues: fixed prices per market, read at `readAt()`. */
function liveAt(prices: Record<string, [bid: number, ask: number]>, readAt: () => Date = () => new Date()) {
  const asked: Target[][] = [];
  setLiveReaderForTests(async (targets) => {
    asked.push(targets);
    const out: LiveBooks = { books: new Map(), fees: new Map(), errors: [] };
    for (const t of targets) {
      const p = prices[t.marketId];
      if (!p) {
        out.errors.push(`${t.marketId}: not found`);
        continue;
      }
      out.books.set(`${t.venue}|${t.marketId}`, snap(t, p[0], p[1], readAt()));
      out.fees.set(`${t.venue}|${t.marketId}`, t.venue === "kalshi" ? kalshiFeeTerms({ feeType: "quadratic", multiplier: 1 }) : polyusFeeTerms(0.11));
    }
    return out;
  });
  return asked;
}

describe("the data and forecasts desk", () => {
  // December 1, 2026, 3 PM ET: nine days before the November CPI release.
  const NOW = new Date("2026-12-01T20:00:00Z");
  const K = kalshi({ marketId: "KXCPI-26NOV-T0.0", title: "Will CPI rise more than 0.0% in November 2026?", subtitle: "Above 0.0%", rulesPrimary: "If the Consumer Price Index (CPI) increases by more than 0.0% (single-decimal) in November 2026, then the market resolves to Yes.", strike: { floor_strike: 0 } });
  const P = poly({ marketId: "cpic-uscpi-nov-mom-2026-12-10-gt0pt0pct", title: "CPI MoM in November: Above 0.0%", rulesPrimary: "(CPI MoM) for November 2026 is above 0.0%. ... scheduled for release on December 10, 2026.", raw: { question: "CPI MoM in November", title: "Above 0.0%" } });
  // The full-length record is needed for a usable track record; the fixture holds eight months, so pad it.
  const longRecord = () => {
    const months = parseNowcastFile(MONTH_FILE);
    const published = months.filter((m) => m.actual.cpi);
    const padded = [...months];
    for (let i = 0; i < 9; i++) for (const m of published) padded.unshift({ ...m, month: `20${10 + i}-${m.month.slice(5)}` });
    return padded;
  };
  async function seed() {
    await saveCatalogue([record(K), record(P)], policy);
    const markets = await loadDataMarkets(NOW);
    const releaseDays = new Map(markets.filter((m) => m.terms).map((m) => [m.terms!.subject, m.terms!.releaseDay]));
    for (const f of clevelandForecasts("mom", longRecord(), releaseDays, etDay(NOW))) await saveForecast(f);
    await getPool().query("ALTER TABLE forecasts DISABLE TRIGGER forecasts_append_only");
    await getPool().query("UPDATE forecasts SET first_seen_at = $1", [new Date(NOW.getTime() - 3600_000)]);
    await getPool().query("ALTER TABLE forecasts ENABLE TRIGGER forecasts_append_only");
    return markets;
  }
  const okAt = { "clevelandfed.nowcast": NOW.getTime() - 60_000 };
  // The test clock: order books are read a second before the scan's own time.
  let clock = NOW;
  const live = (prices: Record<string, [number, number]>) => liveAt(prices, () => new Date(clock.getTime() - 1000));
  const scan = (markets: Awaited<ReturnType<typeof loadDataMarkets>>, at = NOW, ok: Record<string, number> = okAt) => {
    clock = at;
    return scanData(markets, ok, {}, () => true, () => at, ALL_ON);
  };
  const ALL_ON = { inflation: true, jobs: true, gdp: true };

  it("finds the markets it reads and stores each forecast once, with the track record it carried", async () => {
    const markets = await seed();
    expect(markets.map((m) => [m.market.venue, m.terms?.subject])).toEqual(expect.arrayContaining([["kalshi", "us.cpi.mom:2026-11"], ["polyus", "us.cpi.mom:2026-11"]]));
    const f = (await latestForecast("clevelandfed.nowcast", "us.cpi.mom:2026-11", NOW))!;
    expect(f.value).toBeCloseTo(-0.001, 3);
    expect(f.detail).toMatchObject({ asOf: "2026-11-30", releaseDay: "2026-12-10", daysToRelease: 9, pastReleases: 70 });
    // Reading the same thing again stores nothing new; a changed value is a new row and the old one stays.
    const again = clevelandForecasts("mom", longRecord(), new Map([["us.cpi.mom:2026-11", "2026-12-10"]]), etDay(NOW)).find((x) => x.subject === "us.cpi.mom:2026-11")!;
    expect((await saveForecast(again)).isNew).toBe(false);
    expect((await saveForecast({ ...again, value: 0.05 })).isNew).toBe(true);
    const [n] = await q<{ n: string }>("SELECT count(*)::text AS n FROM forecasts WHERE subject = 'us.cpi.mom:2026-11'");
    expect(n!.n).toBe("2");
    await expect(getPool().query("UPDATE forecasts SET value = 1")).rejects.toThrow(/append-only/);
    await expect(getPool().query("DELETE FROM forecasts")).rejects.toThrow(/append-only/);
    // A measure with no market has no release day, so it carries no track record and cannot be used for a call.
    const pce = (await currentForecasts()).find((x) => x.subject === "us.pce.mom:2026-11")!;
    expect(pce.detail).toMatchObject({ releaseDay: null, errors: null });
  });

  it("makes a call when the forecast puts the chance well away from the price, on the snapshot it read", async () => {
    const markets = await seed();
    // The nowcast is about 0.00 and "above 0.0%" needs 0.1 or more. Kalshi has YES at 70 cents;
    // Polymarket US is priced within a cent of our own estimate.
    const f0 = (await latestForecast("clevelandfed.nowcast", "us.cpi.mom:2026-11", NOW))!;
    const ours = (estimate(markets.find((m) => m.market.venue === "kalshi")!.terms!, f0, 9) as { p: number }).p;
    const near = Math.round(ours * 100) / 100;
    const asked = live({ [K.marketId]: [0.69, 0.71], [P.marketId]: [near - 0.01, near + 0.01] });
    const out = await scan(markets);
    expect(out).toMatchObject({ markets: 2, estimated: 2, calls: 1, repeats: 0 });
    // Polymarket US was priced close to our estimate, so it was not called.
    expect(out.noCall).toEqual({ "our estimate is inside the market's price once fees are counted": 1 });
    expect(asked).toHaveLength(1);

    const l = await buildLedger();
    expect(l.calls).toHaveLength(1);
    const c = l.calls[0]!;
    expect(c).toMatchObject({ desk: "data.inflation", venue: "kalshi", marketId: K.marketId, side: "no", yesBid: 0.69, yesAsk: 0.71, aiModel: null, fillPossible: true });
    expect(c.ourProbYes).toBeGreaterThan(0.2);
    expect(c.ourProbYes).toBeLessThan(0.5);
    expect(c.edgeAfterFees).toBeGreaterThanOrEqual(DATA_RULES.minEdgePerContract);
    expect(c.fillAvgPrice).toBeCloseTo(0.31, 4); // NO bought at 1 minus the YES bid
    expect(c.reasons).toMatch(/Cleveland Fed's inflation nowcast put the CPI change over the month for November 2026 at about -?0\.00%, 9 days before the figure is due on December 10, 2026/);
    expect(c.reasons).toMatch(/would be 0\.1% or higher in \d+ of 70 cases, which makes YES about \d+% likely/);
    expect(c.reasons).not.toContain("~");
    expect(c.sources.map((s) => s.title)).toEqual(["Cleveland Fed Inflation Nowcasting: CPI change over the month, November 2026", "Kalshi order book"]);
    // Every source was seen before the call was made.
    for (const s of c.sources) expect(new Date(s.firstSeenAt).getTime()).toBeLessThanOrEqual(c.madeAt.getTime());
    expect(c.extra).toMatchObject({ indicator: "us.cpi.mom", subject: "us.cpi.mom:2026-11", range: { lo: 0.1, hi: null }, releaseDay: "2026-12-10", daysToRelease: 9, method: "track record", pastReleases: 70, minEdge: DATA_RULES.minEdgePerContract });
    // The paper book holds it as a one-market position.
    expect(l.positions).toHaveLength(1);
    expect(l.desks[0]).toMatchObject({ desk: "data.inflation", baseline: false, calls: 1 });
  });

  it("writes no inflation or jobs call while those calls are stopped, but still makes the estimate", async () => {
    const markets = await seed();
    live({ [K.marketId]: [0.69, 0.71], [P.marketId]: [0.69, 0.71] });
    clock = NOW;
    const r = await scanData(markets, okAt, {}, () => true, () => NOW);
    expect(r.calls).toBe(0);
    expect(r.estimated).toBeGreaterThan(0);
    expect(r.noCall[CALLS_STOPPED.inflation]).toBe(r.estimated);
    expect(await q("SELECT id FROM calls")).toHaveLength(0);
  });

  it("makes one call per view, and calls again only when its own estimate has moved", async () => {
    const markets = await seed();
    live({ [K.marketId]: [0.69, 0.71] }); // Polymarket US cannot be read in this test
    await scan(markets);
    // The price moving is not a reason to call again; our estimate has not changed.
    live({ [K.marketId]: [0.79, 0.81] });
    const second = await scan(markets, new Date(NOW.getTime() + 20 * 60_000));
    expect(second.calls).toBe(0);
    expect(second.noCall["already called, and our estimate has not moved since"]).toBe(1);
    // A new nowcast arrives, well above the old one: now it is a different view.
    const f = (await latestForecast("clevelandfed.nowcast", "us.cpi.mom:2026-11", NOW))!;
    await saveForecast({ source: f.source, subject: f.subject, value: 0.12, unit: f.unit, detail: f.detail, url: f.url, sourceTime: null });
    await getPool().query("ALTER TABLE forecasts DISABLE TRIGGER forecasts_append_only");
    await getPool().query("UPDATE forecasts SET first_seen_at = $1 WHERE value = 0.12", [new Date(NOW.getTime() + 25 * 60_000)]);
    await getPool().query("ALTER TABLE forecasts ENABLE TRIGGER forecasts_append_only");
    live({ [K.marketId]: [0.29, 0.31] });
    const third = await scan(markets, new Date(NOW.getTime() + 30 * 60_000));
    expect(third.noCall["already called within the hour"]).toBe(1);
    const fourth = await scan(markets, new Date(NOW.getTime() + 61 * 60_000));
    expect(fourth).toMatchObject({ calls: 1, repeats: 0 }); // the other side this time, so a call of its own
    const l = await buildLedger();
    expect(l.calls.map((c) => c.side)).toEqual(["no", "yes"]);
    expect(l.calls[1]!.ourProbYes).toBeGreaterThan(l.calls[0]!.ourProbYes + 0.05);
    // The book already holds this market, so the second call opens nothing new.
    expect(l.positions).toHaveLength(1);
    expect(l.skipped.map((x) => x.reason)).toEqual(["already holding this market"]);
  });

  it("makes no call on the release day, too far ahead, without a fresh source, without a forecast, or without today's read", async () => {
    const markets = await seed();
    const asked = live({ [K.marketId]: [0.69, 0.71], [P.marketId]: [0.69, 0.71] });
    // On the release day the figure may already be out: a nowcast must not be traded against the result.
    expect((await scan(markets, new Date("2026-12-10T11:00:00Z"))).noCall).toEqual({ "the figure is due today or is already out": 2 });
    expect((await scan(markets, new Date("2026-12-12T11:00:00Z"))).noCall).toEqual({ "the figure is due today or is already out": 2 });
    expect((await scan(markets, new Date("2026-11-01T16:00:00Z"))).noCall).toEqual({ "too far ahead of the release": 2 });
    expect((await scan(markets, NOW, {})).noCall).toEqual({ "the forecast source has not been read lately": 2 });
    expect((await scan(markets, NOW, { "clevelandfed.nowcast": NOW.getTime() - 7 * 3600_000 })).noCall).toEqual({ "the forecast source has not been read lately": 2 });
    // The next day, before the nowcast has been read again, yesterday's track record is not reused.
    expect((await scan(markets, new Date("2026-12-02T20:00:00Z"), { "clevelandfed.nowcast": new Date("2026-12-02T19:59:00Z").getTime() })).noCall).toEqual({ "waiting for today's read of the nowcast": 2 });
    expect(asked).toHaveLength(0);
    expect((await buildLedger()).calls).toHaveLength(0);
    // A market for a month with no forecast is left alone.
    await getPool().query("TRUNCATE forecasts RESTART IDENTITY");
    expect((await scan(markets)).noCall).toEqual({ "no forecast for this period yet": 2 });
  });

  it("cannot use a forecast it had not yet seen", async () => {
    const markets = await seed();
    live({ [K.marketId]: [0.69, 0.71], [P.marketId]: [0.69, 0.71] });
    // Two hours before the forecast was first logged, the desk has nothing to go on.
    const early = new Date(NOW.getTime() - 2 * 3600_000);
    expect((await scan(markets, early, { "clevelandfed.nowcast": early.getTime() - 60_000 })).noCall).toEqual({ "no forecast for this period yet": 2 });
    // And the writer itself refuses a call dated before one of its sources was first seen.
    const t: Target = { venue: "kalshi", marketId: K.marketId };
    const s = snap(t, 0.69, 0.71, new Date(early.getTime() - 1000));
    const terms = kalshiFeeTerms({ feeType: "quadratic", multiplier: 1 });
    const c = chooseSide(0.3, s, terms, { minEdge: 0.05, stake: 100 });
    if (!c.ok) throw new Error("expected a side");
    const f = (await latestForecast("clevelandfed.nowcast", "us.cpi.mom:2026-11", NOW))!;
    await expect(
      writeSingleCall({ desk: "data.inflation", ourProbYes: 0.3, reasons: "test", sources: [{ title: "nowcast", url: null, firstSeenAt: f.firstSeenAt.toISOString() }] }, s, terms, c.choice, early),
    ).rejects.toThrow(/no hindsight: source "nowcast" was first seen after the moment of the call/);
    expect((await buildLedger()).calls).toHaveLength(0);
  });

  it("reads each source when it is due, reports a failure and carries on", async () => {
    const state: Record<string, { triedAt?: number; okAt?: number }> = {
      "clevelandfed.nowcast": { triedAt: Date.now(), okAt: Date.now() },
      "chicagofed.cflmi": { triedAt: Date.now(), okAt: Date.now() },
      "atlantafed.gdpnow": { triedAt: Date.now(), okAt: Date.now() },
      "atlantafed.gdpnow.history": { triedAt: Date.now(), okAt: Date.now() },
      "nyfed.nowcast": { triedAt: Date.now(), okAt: Date.now() },
      "atlantafed.mpt": { triedAt: Date.now(), okAt: Date.now() },
      "fred.releases": { triedAt: Date.now(), okAt: Date.now() },
      "alfred.inflation": { triedAt: Date.now(), okAt: Date.now() },
    };
    // Nothing is due, so nothing is read (and no network is touched).
    expect(await readSources(state, [], {})).toEqual([]);
    // A failed read is tried again after 30 minutes, not after its usual 6 hours.
    const failedAt = Date.now() - 31 * 60_000;
    const due = { ...state, "fred.releases": { triedAt: failedAt, okAt: failedAt - 1000 } };
    const r = await readSources(due, [], {}, Date.now());
    expect(r.map((x) => x.source)).toEqual(["fred.releases"]);
    expect(periodLabel("2026Q4")).toBe("the fourth quarter of 2026");
    expect(periodLabel("2026-11")).toBe("November 2026");
  });

  it("estimates unemployment from the published percentiles and GDP from GDPNow's own track record", async () => {
    const u3Terms = (termsFor(poly({ marketId: "urc-usunemp-sa-november-2026-12-04-gt4pt2pct", rulesPrimary: "for November 2026 is above 4.2%.", raw: { title: "Above 4.2%" } })) as unknown as { terms: never }).terms;
    const cf = parseCflmi(CFLMI);
    const { row: u } = await saveForecast({ source: "chicagofed.cflmi", subject: "us.unrate:2026-11", value: cf.quantiles[50], unit: "percent", detail: { release: cf.release, quantiles: cf.quantiles }, url: null, sourceTime: null });
    const eu = estimate(u3Terms, u, 3);
    expect(eu).toMatchObject({ method: "percentiles" });
    expect((eu as { p: number }).p).toBeCloseTo(0.25, 2);
    expect((eu as { why: string }).why).toMatch(/Chicago Fed's advance forecast put the unemployment rate for November 2026 at about 4\.16%, with about one chance in six of 4\.02% or lower and one in six of 4\.3% or higher, 3 days before/);

    const gTerms = (termsFor(kalshi({ seriesId: "KXGDP", title: "Will **real GDP** increase by more than 2.0% in Q4 2026?", subtitle: "Above 2.0%", rulesPrimary: "increases by more than 2.0", closeTime: new Date("2027-01-28T13:29:00Z"), strike: { floor_strike: 2 } })) as unknown as { terms: never }).terms;
    const g = parseGdpNowFeed(GDP_FEED);
    const { row: gf } = await saveForecast({ source: "atlantafed.gdpnow", subject: "us.gdp.saar:2026Q4", value: g.value, unit: "percent, annual rate", detail: { asOfText: g.asOfText }, url: null, sourceTime: g.published });
    // GDPNow's own track record at the same distance, from the Atlanta Fed workbook (real file, trimmed).
    const hist = parseGdpNowHistory(openXlsx(readFileSync(`${__dirname}/fixtures/atlantafed-gdpnow-history.xlsx`)));
    const byDays = gdpNowErrorsByDays(hist, "2026-11-30", 30);
    const { row: hf } = await saveForecast({ source: "atlantafed.gdpnow.history", subject: "us.gdp.saar:errors", value: 60, unit: "past quarters", detail: { byDays }, url: null, sourceTime: null });
    const eg = estimate(gTerms, gf, 20, { gdpHistory: hf, nyfed: null });
    expect(eg).toMatchObject({ method: "track record" });
    const n20 = byDays["20"]!.length;
    const hits = byDays["20"]!.filter((e) => Math.round((2.9 + e) * 10) / 10 > 2.0 + 1e-9).length;
    expect((eg as { p: number }).p).toBeCloseTo((hits + 1) / (n20 + 2), 6);
    expect((eg as { why: string }).why).toMatch(/GDPNow estimate for growth in the fourth quarter of 2026 was 2\.9% \(annual rate\) as of its November 25 update, 20 days before/);
    expect((eg as { why: string }).why).toMatch(/no New York Fed Staff Nowcast/);
    // Too far out for its own record, or no record at all: no estimate.
    expect(estimate(gTerms, gf, 45, { gdpHistory: hf })).toEqual({ skip: "GDPNow's own track record at this distance is too short to use" });
    expect(estimate(gTerms, gf, 20, {})).toEqual({ skip: "GDPNow's own track record at this distance is too short to use" });
    // The NY Fed nowcast is the cross-check: close agrees, far apart means no call.
    const { row: near } = await saveForecast({ source: "nyfed.nowcast", subject: "us.gdp.saar:2026Q4", value: 2.99, unit: "percent, annual rate", detail: { asOf: "2026-11-27" }, url: null, sourceTime: null });
    expect((estimate(gTerms, gf, 20, { gdpHistory: hf, nyfed: near }) as { why: string }).why).toMatch(/New York Fed Staff Nowcast for the same quarter was 2\.99%/);
    const far = { ...near, value: 1.5 };
    expect(estimate(gTerms, gf, 20, { gdpHistory: hf, nyfed: far })).toEqual({ skip: "GDPNow and the NY Fed Staff Nowcast differ by more than 1 point" });
  });

  it("puts every desk rule into the rules version", () => {
    const m = rulesManifest();
    expect(m.desks.data.gates.minEdgePerContract).toBe(DATA_RULES.minEdgePerContract);
    expect(m.desks.data.kalshiSeries.KXCPI).toBe("us.cpi.mom");
    expect(m.desks.baselines.rules.sampleSize).toBe(BASE_RULES.sampleSize);
  });
});

describe("first releases (ALFRED vintages) in the nowcast's track record", () => {
  it("replaces each published figure with its first release and vintage day, and counts fallbacks", async () => {
    const { withFirstReleases, errorSample } = await import("@/sources/clevelandfed");
    const month = (m: string, actual: number, day: string) => ({
      month: m,
      updated: null,
      nowcast: { cpi: [{ day: "2026-09-01", value: 0.2 }], corecpi: [], pce: [], corepce: [] },
      actual: { cpi: { day, value: actual }, corecpi: null, pce: null, corepce: null },
    });
    const months = [month("2026-08", 0.35, "2026-09-11"), month("2026-09", 0.25, "2026-10-15")];
    const fr = withFirstReleases(months as never, (measure, m) => (measure === "cpi" && m === "2026-08" ? { day: "2026-09-10", value: 0.4 } : null));
    expect(fr.replaced).toBe(1);
    expect(fr.fellBack).toBe(1);
    expect(fr.months[0]!.actual.cpi).toEqual({ day: "2026-09-10", value: 0.4 });
    expect(fr.months[1]!.actual.cpi).toEqual({ day: "2026-10-15", value: 0.25 });
    // The miss is measured against the first release (0.4 - 0.2), not the later figure.
    expect(errorSample(fr.months, "cpi", 5)[0]).toBeCloseTo(0.2, 6);
  });
});

describe("choosing a side", () => {
  const t: Target = { venue: "polyus", marketId: "m" };
  const terms = polyusFeeTerms(0.11);
  it("buys the side our estimate favours, only when the edge after the fee is big enough", () => {
    const yes = chooseSide(0.6, snap(t, 0.4, 0.42), terms, { minEdge: 0.05, stake: 100 });
    expect(yes).toMatchObject({ ok: true, choice: { side: "yes" } });
    const no = chooseSide(0.2, snap(t, 0.4, 0.42), terms, { minEdge: 0.05, stake: 100 });
    expect(no).toMatchObject({ ok: true, choice: { side: "no" } });
    if (no.ok) {
      expect(no.choice.fill.avgPrice).toBeCloseTo(0.6, 4);
      expect(no.choice.fill.cost + no.choice.fill.fee).toBeLessThanOrEqual(100);
      expect(no.choice.edge).toBeCloseTo(0.8 - (no.choice.fill.cost + no.choice.fill.fee) / no.choice.fill.contracts, 4);
    }
    expect(chooseSide(0.45, snap(t, 0.4, 0.42), terms, { minEdge: 0.05, stake: 100 })).toEqual({ ok: false, why: "our estimate is inside the market's price once fees are counted" });
    expect(chooseSide(0.6, { ...snap(t, 0.4, 0.42), yesBid: null, yesBids: [] }, terms, { minEdge: 0.05, stake: 100 })).toEqual({ ok: false, why: "no two-sided price" });
    expect(chooseSide(0.6, snap(t, 0.4, 0.42), polyusFeeTerms(null), { minEdge: 0.05, stake: 100 })).toMatchObject({ ok: false });
  });
  it("a baseline takes its side whatever the edge", () => {
    const c = takeSide("yes", 0.41, snap(t, 0.4, 0.42), terms, 100);
    expect(c).toMatchObject({ ok: true, choice: { side: "yes", limitPrice: null } });
    if (c.ok) expect(c.choice.edge).toBeLessThan(0);
  });
});

// ---- baselines ----

describe("the baselines", () => {
  const mk = (i: number, closeInDays = 10): CatalogueRecord => ({
    ...record(poly({ marketId: `base-mkt-${String(i).padStart(2, "0")}`, title: `Market ${i}`, closeTime: new Date(Date.now() + closeInDays * 86_400_000) })),
  });
  async function seedWatched(n: number) {
    await saveCatalogue(Array.from({ length: n }, (_, i) => mk(i)), policy);
    await getPool().query("UPDATE markets SET watched = true, watch_reason = 'auto'");
    // A recent two-sided price for each, so the sample may draw them.
    await saveSnapshots(Array.from({ length: n }, (_, i) => snap({ venue: "polyus", marketId: `base-mkt-${String(i).padStart(2, "0")}` }, 0.5, 0.52, new Date(Date.now() - 600_000))));
  }

  it("draws the same sample for the same day, and a different one the next day", () => {
    const universe: Target[] = Array.from({ length: 60 }, (_, i) => ({ venue: "polyus" as const, marketId: `m${i}` }));
    const a = drawSample("2026-12-01", universe);
    expect(a).toHaveLength(BASE_RULES.sampleSize);
    expect(drawSample("2026-12-01", [...universe].reverse())).toEqual(a);
    expect(drawSample("2026-12-02", universe)).not.toEqual(a);
    expect(randomSide(7, universe[0]!)).toBe(randomSide(7, universe[0]!));
    // Over many markets the hash picks each side about half the time.
    const yes = universe.filter((t) => randomSide(7, t) === "yes").length;
    expect(yes).toBeGreaterThan(15);
    expect(yes).toBeLessThan(45);
    expect(fadeSide(0.1)).toBe("no");
    expect(fadeSide(0.15)).toBe("no");
    expect(fadeSide(0.5)).toBeNull();
    expect(fadeSide(0.9)).toBe("yes");
    expect([0.34, 0.35, 0.5, 0.65, 0.66].map(inRandomBand)).toEqual([false, true, true, true, false]);
    expect(tooMuchSlippage({ avgPrice: 0.52, parts: [{ price: 0.5 }] })).toBe(false);
    expect(tooMuchSlippage({ avgPrice: 0.525, parts: [{ price: 0.5 }] })).toBe(true);
    expect(tooMuchSlippage({ avgPrice: null, parts: [] })).toBe(false);
    // The random pick's match: a fixed hash order, the same whatever order the candidates come in.
    const m = pickMatch(7, universe);
    expect(pickMatch(7, [...universe].reverse())).toEqual(m);
    expect(pickMatch(7, universe, new Set([`${m!.venue}|${m!.marketId}`]))).not.toEqual(m);
    expect(pickMatch(7, [])).toBeNull();
    expect(matchWindow({ hoursToClose: 240 })).toEqual([120, 480]);
    expect(matchWindow({ hoursToClose: 8 })[0]).toBe(BASE_RULES.minHoursToClose);
  });

  it("the random pick makes one call for each of our recent calls: same category, similar time to close, priced near even", async () => {
    await seedWatched(4);
    await saveCatalogue([mk(5, 40)], policy); // 40 days to close: outside half to twice our call's 10 days
    await getPool().query("UPDATE markets SET watched = true WHERE market_id = 'base-mkt-05'");
    await getPool().query("UPDATE markets SET category = 'crypto' WHERE market_id = 'base-mkt-03'"); // another category
    const t0 = { venue: "polyus" as const, marketId: "base-mkt-00" };
    await saveSnapshots([snap({ venue: "polyus", marketId: "base-mkt-05" }, 0.5, 0.52), { ...snap({ venue: "polyus", marketId: "base-mkt-02" }, 0.1, 0.12) }]); // 02 is now a long shot
    const terms = polyusFeeTerms(0.11);
    const own = takeSide("yes", 0.6, snap(t0, 0.5, 0.52), terms, 100);
    if (!own.ok) throw new Error("no fill");
    const ours = await writeSingleCall({ desk: "news", ourProbYes: 0.6, reasons: "test", sources: [] }, snap(t0, 0.5, 0.52), terms, own.choice);
    const id = ours.ids[0]!;
    const srcs = await matchSources();
    expect(srcs).toHaveLength(1);
    expect(srcs[0]!.hoursToClose).toBeCloseTo(240, 0);

    liveAt(Object.fromEntries(["00", "01", "02", "03", "05"].map((i) => [`base-mkt-${i}`, [0.5, 0.52]])) as Record<string, [number, number]>);
    const out = await callMatchedRandom({}, () => true);
    expect(out.calls).toEqual({ [BASE_DESKS.random]: 1 });
    const r = (await buildLedger()).calls.find((c) => c.desk === BASE_DESKS.random)!;
    expect(["base-mkt-00", "base-mkt-01"]).toContain(r.marketId); // same category, about 10 days, priced near even
    expect(r.extra).toMatchObject({ baseline: true, matchedTo: String(id), matchedDesk: "news" });
    expect(r.side).toBe(randomSide(id, { venue: r.venue, marketId: r.marketId }));
    expect(r.reasons).toMatch(new RegExp(`Matched to call ${id} \\(news\\)`));
    // Matched once: the next run finds nothing to match.
    expect((await callMatchedRandom({}, () => true)).handled).toBe(0);
  });

  it("samples only markets with a recent two-sided price", async () => {
    await seedWatched(3);
    const t = (i: number) => ({ venue: "polyus" as const, marketId: `base-mkt-0${i}` });
    await saveSnapshots([
      { ...snap(t(1), 0.5, 0.52), yesBid: null, yesBids: [] }, // latest is one-sided
      { ...snap(t(2), 0.5, 0.52), yesAsk: null, yesAsks: [] },
    ]);
    await saveCatalogue([mk(3), mk(4)], policy);
    await getPool().query("UPDATE markets SET watched = true WHERE market_id IN ('base-mkt-03','base-mkt-04')");
    await saveSnapshots([snap(t(3), 0.5, 0.52, new Date(Date.now() - 5 * 3600_000))]); // too old; market 04 has no price at all
    expect((await baselineUniverse()).map((x) => x.marketId)).toEqual(["base-mkt-00"]);
  });

  it("no baseline takes a fill more than 2 cents worse than the best price", async () => {
    await seedWatched(3);
    const u = await baselineUniverse();
    liveAt({ "base-mkt-00": [0.2, 0.22], "base-mkt-01": [0.5, 0.52], "base-mkt-02": [0.5, 0.52] });
    // Market 02's book is thin at the best price: a $100 fill would climb far up the asks.
    setLiveReaderForTests(async (targets) => {
      const out: LiveBooks = { books: new Map(), fees: new Map(), errors: [] };
      for (const x of targets) {
        const b = x.marketId === "base-mkt-00" ? snap(x, 0.2, 0.22) : snap(x, 0.5, 0.52);
        if (x.marketId === "base-mkt-02") {
          b.yesBids = [[0.5, 5], [0.4, 500]];
          b.yesAsks = [[0.52, 5], [0.6, 500]];
        }
        out.books.set(`${x.venue}|${x.marketId}`, b);
        out.fees.set(`${x.venue}|${x.marketId}`, polyusFeeTerms(0.11));
      }
      return out;
    });
    const out = await callBaselines({ day: "2026-12-01", size: 3, universe: 3 }, u.map((target, i) => ({ target, rank: i + 1 })), {}, () => true);
    expect(out.calls).toEqual({ [BASE_DESKS.market]: 2 });
    expect(out.noCall).toMatchObject({ "fill more than 2¢ worse than the best price": 1 });
    expect((await q<{ market_id: string }>("SELECT DISTINCT market_id FROM calls ORDER BY 1")).map((r) => r.market_id)).toEqual(["base-mkt-00", "base-mkt-01"]);
  });

  it("samples only watched, open, tradable markets closing soon, and never the same market twice", async () => {
    await seedWatched(6);
    await saveCatalogue([mk(90, 60), mk(91, 0.1)], policy); // too far out, and closing within hours
    await getPool().query("UPDATE markets SET watched = true WHERE market_id IN ('base-mkt-90','base-mkt-91')");
    await getPool().query("UPDATE markets SET watched = false WHERE market_id = 'base-mkt-05'");
    const u = await baselineUniverse();
    expect(u.map((t) => t.marketId)).toEqual(["base-mkt-00", "base-mkt-01", "base-mkt-02", "base-mkt-03", "base-mkt-04"]);

    liveAt(Object.fromEntries(u.map((t, i) => [t.marketId, i === 0 ? [0.08, 0.1] : i === 1 ? [0.9, 0.92] : [0.5, 0.52]])) as Record<string, [number, number]>);
    const out = await callBaselines({ day: "2026-12-01", size: u.length, universe: u.length }, u.map((target, i) => ({ target, rank: i + 1 })), {}, () => true);
    expect(out.handled).toBe(5);
    // Every market gets "always the market"; only the two priced as long shots get the fade. The random pick is matched to our own calls instead.
    expect(out.calls).toEqual({ [BASE_DESKS.market]: 5, [BASE_DESKS.longshot]: 2 });
    expect(await baselineUniverse()).toEqual([]);

    const l = await buildLedger();
    expect(l.calls).toHaveLength(7);
    const first = l.calls.filter((c) => c.marketId === "base-mkt-00");
    // One read of the order book, shared by the three baselines.
    expect(new Set(first.map((c) => c.snapshotId)).size).toBe(1);
    expect(first.find((c) => c.desk === BASE_DESKS.market)).toMatchObject({ side: "no", ourProbYes: 0.09, yesMid: 0.09 });
    expect(first.find((c) => c.desk === BASE_DESKS.longshot)).toMatchObject({ side: "no" });
    expect(l.calls.find((c) => c.marketId === "base-mkt-01" && c.desk === BASE_DESKS.longshot)).toMatchObject({ side: "yes" });
    expect(first[0]!.reasons).toMatch(/^Baseline, not a view\./);
    expect(first[0]!.extra).toMatchObject({ baseline: true, sampleDay: "2026-12-01", sampleRank: 1 });
    // Baselines are scored but never take a place in the paper book.
    expect(l.positions).toHaveLength(0);
    expect(l.skipped).toHaveLength(0);
    expect(l.desks.map((d) => [d.desk, d.baseline, d.calls])).toEqual([[BASE_DESKS.longshot, true, 2], [BASE_DESKS.market, true, 5]]);
  });

  it("scores a baseline at the market's own score, and its profit or loss at its logged fill", async () => {
    await seedWatched(1);
    const [t] = await baselineUniverse();
    liveAt({ [t!.marketId]: [0.08, 0.1] });
    await callBaselines({ day: "2026-12-01", size: 1, universe: 1 }, [{ target: t!, rank: 1 }], {}, () => true);
    await saveResolution({ venue: "polyus", marketId: t!.marketId, outcome: "no", settlementValue: 0, resolvedAt: new Date().toISOString(), source: "test", venueStatus: null, raw: {} });
    const l = await buildLedger();
    const line = l.desks.find((d) => d.desk === BASE_DESKS.market)!;
    expect(line.scored).toBe(1);
    expect(line.brierOurs).toBeCloseTo(line.brierMarket!, 10);
    // It bought NO at 92 cents (1 minus the 8-cent YES bid) and NO paid a dollar.
    const call = l.calls.find((c) => c.desk === BASE_DESKS.market)!;
    expect(call.fillAvgPrice).toBeCloseTo(0.92, 4);
    expect(line.refResolved).toBe(1);
    expect(line.refStaked).toBeCloseTo(call.fillCost + call.fillFee, 6);
    expect(line.refPnl).toBeCloseTo(call.fillContracts - call.fillCost - call.fillFee, 6);
    expect(line.refPnl).toBeGreaterThan(0);
    expect(line.pnl).toBe(0); // nothing in the book
  });

  it("the job draws one sample a day, saves it, and carries on where it stopped", async () => {
    await seedWatched(4);
    liveAt(Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`base-mkt-0${i}`, [0.5, 0.52]])) as Record<string, [number, number]>);
    const today = etDay();
    // A sample saved earlier today with one market already done.
    const sample = drawSample(today, await baselineUniverse());
    await getPool().query("INSERT INTO job_state (job, state) VALUES ('base.desks', $1)", [JSON.stringify({ day: today, sample, next: 1, universe: 4 })]);
    const r = await runJob("base.desks", ["base.desks"], baselinesJob);
    expect(r.outcome).toBe("done");
    expect(r.note).toMatch(/3 sampled market\(s\) handled, 3 baseline call\(s\) written; random pick: none of our calls waiting for a match/);
    const called = await q<{ market_id: string }>("SELECT DISTINCT market_id FROM calls ORDER BY 1");
    expect(called.map((c) => c.market_id)).toEqual(sample.slice(1).map((s) => s.marketId).sort());
    // Run again the same day: nothing more is drawn or written.
    const again = await runJob("base.desks", ["base.desks"], baselinesJob);
    expect(again.note).toMatch(/today's sample is done/);
    expect((await q("SELECT 1 FROM calls")).length).toBe(3);
  });

  it("stores a published outcome once, like a forecast", async () => {
    const a = { source: "bls", subject: "us.cpi.mom:2026-11", value: 0.1, unit: "percent", detail: {}, url: null, sourceTime: null };
    expect((await saveActual(a)).isNew).toBe(true);
    expect((await saveActual(a)).isNew).toBe(false);
    await expect(getPool().query("UPDATE actuals SET value = 2")).rejects.toThrow(/append-only/);
  });
});
