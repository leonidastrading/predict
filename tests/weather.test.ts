import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

// The weather part of the data desk, against a real Postgres and the National
// Weather Service's real responses saved on 2026-12-01 (no network).
process.env.DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? "postgres://predict:predict@localhost:5432/predict_test";

const { closePool, ensureMigrated, getPool, q, resetForTests } = await import("@/lib/db");
const { DEFAULT_SETTINGS } = await import("@/lib/settings");
const { saveActual, saveForecast } = await import("@/lib/forecasts");
const { buildLedger } = await import("@/lib/ledger");
const { polyusFeeTerms, kalshiFeeTerms } = await import("@/rules/fees");
const { rulesManifest } = await import("@/rules/version");
const { dayStart, durationHours, localDay, parseClimateReport, parseGridTemps, parseStation } = await import("@/sources/nws");
const { CALLS_STOPPED, loadWeatherMarkets, scanWeather, weatherErrors, weatherTermsFor } = await import("@/desks/data/weather");
const { WEATHER_RULES } = await import("@/desks/data/weatherRules");
const { setLiveReaderForTests } = await import("@/desks/single");
const { replayWeather } = await import("@/desks/data/weatherReplay");
const { saveCatalogue, saveResolution, saveSnapshots } = await import("@/lib/store");
import type { WeatherMarket, WeatherState } from "@/desks/data/weather";
import type { LiveBooks, Target } from "@/desks/single";
import type { CatalogueRecord, Snapshot } from "@/venues/types";

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8")) as Record<string, unknown>;
const GRID = fixture("nws-gridpoint.json");
const STATION = fixture("nws-station.json");
const POINT = fixture("nws-point.json");
const AFTERNOON = fixture("nws-cli-afternoon.json") as { productText: string };
const MORNING = fixture("nws-cli-morning.json") as { productText: string };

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

describe("National Weather Service replies", () => {
  it("reads a station's position, time zone and forecast grid square", () => {
    expect(parseStation("KNYC", STATION, POINT)).toEqual({
      stationId: "KNYC", name: "New York City, Central Park", lat: 40.78333, lon: -73.96667, timeZone: "America/New_York", gridId: "OKX", gridX: 34, gridY: 45,
    });
    expect(() => parseStation("KNYC", {}, POINT)).toThrow(/no position or time zone/);
    expect(() => parseStation("KNYC", STATION, {})).toThrow(/no forecast grid square/);
  });

  it("turns the grid's highs and lows into one value per local day, in Fahrenheit", () => {
    const temps = parseGridTemps(GRID, "America/New_York");
    const get = (kind: string, day: string) => temps.find((t) => t.kind === kind && t.day === day);
    // 8.33 C from 7 AM to 8 PM on December 1 is a high of 47 F for December 1.
    expect(get("tmax", "2026-12-01")).toMatchObject({ valueF: 47, partial: false, validTime: "2026-12-01T12:00:00+00:00/PT13H" });
    expect(get("tmax", "2026-12-02")!.valueF).toBe(50);
    // The overnight low that runs into the morning of December 2 belongs to December 2.
    expect(get("tmin", "2026-12-02")).toMatchObject({ valueF: 38, validTime: "2026-12-02T00:00:00+00:00/PT14H" });
    expect(get("tmin", "2026-12-01")!.valueF).toBe(41);
    // The short period left of a day already under way is marked as partial.
    expect(get("tmax", "2026-11-30")).toMatchObject({ partial: true, valueF: 61 });
    expect(durationHours("PT13H")).toBe(13);
    expect(durationHours("P7DT5H")).toBe(173);
    expect(() => durationHours("13 hours")).toThrow(/not a duration/);
    expect(() => parseGridTemps({ properties: { maxTemperature: { uom: "wmoUnit:degF", values: [] }, minTemperature: { uom: "wmoUnit:degC", values: [] } } }, "America/New_York")).toThrow(/not degrees Celsius/);
    expect(() => parseGridTemps({ properties: {} }, "America/New_York")).toThrow(/maxTemperature is missing/);
  });

  it("knows where a day begins in the station's own time zone", () => {
    expect(dayStart("2026-12-02", "America/New_York").toISOString()).toBe("2026-12-02T05:00:00.000Z");
    expect(dayStart("2026-07-02", "America/New_York").toISOString()).toBe("2026-07-02T04:00:00.000Z");
    expect(dayStart("2026-12-02", "America/Los_Angeles").toISOString()).toBe("2026-12-02T08:00:00.000Z");
    expect(localDay(new Date("2026-12-02T04:30:00Z"), "America/New_York")).toBe("2026-12-01");
    expect(localDay(new Date("2026-12-02T04:30:00Z"), "America/Chicago")).toBe("2026-12-01");
  });

  it("takes the reading only from the report that covers the whole day", () => {
    // The morning report, issued after midnight, gives all of yesterday.
    expect(parseClimateReport(MORNING.productText)).toEqual({ day: "2026-11-29", complete: true, maxF: 58, minF: 43 });
    // The afternoon report covers only part of the day and is not used as the reading.
    expect(parseClimateReport(AFTERNOON.productText)).toEqual({ day: "2026-11-30", complete: false, maxF: 58, minF: 51 });
    expect(() => parseClimateReport("nothing here")).toThrow(/no summary line/);
    // A record high is flagged with a letter after the number.
    expect(parseClimateReport(MORNING.productText.replace("MAXIMUM         58 ", "MAXIMUM         70R")).maxF).toBe(70);
    expect(parseClimateReport(MORNING.productText.replace("MAXIMUM         58 ", "MAXIMUM         MM ")).maxF).toBeNull();
  });
});

const kalshi = (over: Partial<WeatherMarket> & { strike?: Record<string, unknown> } = {}): WeatherMarket => ({
  venue: "kalshi", marketId: "KXHIGHNY-26DEC02-B44.5", seriesId: "KXHIGHNY", title: "Will the maximum temperature be 44-45° on Dec 2, 2026?", subtitle: "44° to 45°",
  rulesPrimary: "If the maximum temperature recorded at New York City (CLINYC) for Dec 2, 2026, is between 44-45° fahrenheit according to The Weather Company, then the market resolves to Yes.",
  raw: { market: { strike_type: "between", floor_strike: 44, cap_strike: 45, ...over.strike } }, ...over,
});
const poly = (over: Partial<WeatherMarket> = {}): WeatherMarket => ({
  venue: "polyus", marketId: "tc-temp-nychigh-2026-12-02-gte44lt45f", seriesId: null, title: "Highest temperature in NYC on December 2?: 44 to 45", subtitle: null,
  rulesPrimary: "Will the highest temperature recorded at Central Park (KNYC) in New York for 2026-12-02 as reported by the National Weather Service's Climatological Report (Daily) be between 44F and 45F? Outcome verified from NWS Climatological Report.",
  raw: { question: "Highest temperature in NYC on December 2?", title: "44 to 45" }, ...over,
});

describe("reading a temperature market's terms", () => {
  it("reads the station, the day, high or low and the range on both venues", () => {
    expect(weatherTermsFor(kalshi())).toEqual({
      ok: true,
      terms: { kind: "tmax", stationId: "KNYC", day: "2026-12-02", subject: "wx.tmax:KNYC:2026-12-02", range: { lo: 44, hi: 45 }, needs: "44°F to 45°F", settledBy: "The Weather Company" },
    });
    expect(weatherTermsFor(poly())).toMatchObject({
      ok: true,
      terms: { kind: "tmax", stationId: "KNYC", day: "2026-12-02", subject: "wx.tmax:KNYC:2026-12-02", range: { lo: 44, hi: 45 }, settledBy: "the National Weather Service's daily climate report" },
    });
    // "Greater than 49" is 50 or above; "less than 44" is 43 or below.
    expect(weatherTermsFor(kalshi({ subtitle: "50° or above", strike: { strike_type: "greater", floor_strike: 49, cap_strike: undefined } }))).toMatchObject({ ok: true, terms: { range: { lo: 50, hi: null }, needs: "50°F or higher" } });
    expect(weatherTermsFor(kalshi({ subtitle: "43° or below", strike: { strike_type: "less", floor_strike: undefined, cap_strike: 44 } }))).toMatchObject({ ok: true, terms: { range: { lo: null, hi: 43 }, needs: "43°F or lower" } });
    expect(weatherTermsFor(poly({ marketId: "tc-temp-nychigh-2026-12-02-gte51f", raw: { title: "51 or above" } }))).toMatchObject({ ok: true, terms: { range: { lo: 51, hi: null } } });
    expect(weatherTermsFor(poly({ marketId: "tc-temp-nychigh-2026-12-02-lt43f", raw: { title: "42 or below" } }))).toMatchObject({ ok: true, terms: { range: { lo: null, hi: 42 } } });
    const low = weatherTermsFor(kalshi({ seriesId: "KXLOWTNYC", rulesPrimary: "If the minimum temperature recorded at New York City (CLINYC) for Dec 2, 2026, is between 44-45° fahrenheit according to The Weather Company, then the market resolves to Yes." }));
    expect(low).toMatchObject({ ok: true, terms: { kind: "tmin", subject: "wx.tmin:KNYC:2026-12-02" } });
  });

  it("leaves alone what is not a temperature market, and skips with a reason what it cannot read exactly", () => {
    expect(weatherTermsFor(kalshi({ seriesId: "KXHIGHINFLATION", rulesPrimary: "If CPI inflation reaches 4%..." }))).toBeNull();
    expect(weatherTermsFor(kalshi({ seriesId: "KXRAINNYC" }))).toBeNull();
    expect(weatherTermsFor(poly({ marketId: "raincli-rain-daily-2026-12-01-knyc" }))).toBeNull();
    expect(weatherTermsFor(kalshi({ subtitle: "46° to 47°" }))).toMatchObject({ ok: false, skip: expect.stringMatching(/do not agree/) });
    expect(weatherTermsFor(kalshi({ seriesId: "KXLOWTNYC" }))).toEqual({ ok: false, skip: "the series name and the rules disagree on high or low" });
    expect(weatherTermsFor(kalshi({ rulesPrimary: "If the maximum temperature recorded at New York City (CLINYC) for Dec 2, 2026, is between 44-45° according to AccuWeather, then Yes." }))).toMatchObject({ ok: false, skip: expect.stringMatching(/settlement source/) });
    expect(weatherTermsFor(poly({ marketId: "tc-temp-nychigh-2026-12-03-gte44lt45f" }))).toEqual({ ok: false, skip: "the day in the market id is not the day in the rules" });
    expect(weatherTermsFor(poly({ marketId: "tc-temp-nyclow-2026-12-02-gte44lt45f" }))).toEqual({ ok: false, skip: "the market id and the rules disagree on high or low" });
    expect(weatherTermsFor(poly({ raw: { title: "44-ish" } }))).toMatchObject({ ok: false, skip: expect.stringMatching(/not one this desk reads/) });
  });
});

// ---- the track record and the desk ----

const policy = DEFAULT_SETTINGS.mi_policy;
const NYC = { stationId: "KNYC", name: "New York City, Central Park", lat: 40.78, lon: -73.97, timeZone: "America/New_York", gridId: "OKX", gridX: 34, gridY: 45 };
const record = (m: WeatherMarket): CatalogueRecord => ({
  venue: m.venue, marketId: m.marketId, eventId: m.venue === "kalshi" ? "KXHIGHNY-26DEC02" : null, seriesId: m.seriesId, title: m.title, subtitle: m.subtitle,
  rulesPrimary: m.rulesPrimary, rulesSecondary: null, settlementSources: null, contractTermsUrl: null, venueCategory: m.venue === "kalshi" ? "Climate and Weather" : "weather",
  openTime: null, closeTime: "2036-01-01T00:00:00Z", expectedResolveTime: null, latestResolveTime: null, status: m.venue === "kalshi" ? "active" : "MARKET_STATUS_OPEN",
  feeSchedule: m.venue === "kalshi"
    ? { model: "quadratic", venueFeeType: "quadratic", coefficient: null, multiplier: 1, source: "test" }
    : { model: "quadratic", venueFeeType: "theta", coefficient: 0.11, multiplier: null, source: "test" },
  url: null, raw: m.raw,
});

/** Log a forecast and, optionally, its reading, as if seen `leadHours` before the day began. */
async function logDay(kind: "tmax" | "tmin", day: string, forecastF: number, actualF: number | null, leadHours: number, station = "KNYC", ensMeanF: number | null = forecastF) {
  const start = dayStart(day, "America/New_York");
  const seen = new Date(start.getTime() - leadHours * 3600_000);
  const { row } = await saveForecast({ source: "nws.grid", subject: `wx.${kind}:${station}:${day}`, value: forecastF, unit: "degrees Fahrenheit", detail: { station, dayStart: start.toISOString() }, url: null, sourceTime: null });
  const ids = [row.id];
  if (ensMeanF !== null) {
    // 51 runs around the mean, as the ensemble reports them.
    const members = Array.from({ length: 51 }, (_, i) => ensMeanF + ((i % 3) - 1));
    const e = await saveForecast({ source: "openmeteo.ensemble", subject: `wx.${kind}:${station}:${day}`, value: ensMeanF, unit: "degrees Fahrenheit (ensemble mean)", detail: { station, members }, url: null, sourceTime: null });
    ids.push(e.row.id);
  }
  await getPool().query("ALTER TABLE forecasts DISABLE TRIGGER forecasts_append_only");
  await getPool().query("UPDATE forecasts SET first_seen_at = $2 WHERE id = ANY($1::bigint[])", [ids, seen]);
  await getPool().query("ALTER TABLE forecasts ENABLE TRIGGER forecasts_append_only");
  if (actualF !== null) {
    const a = await saveActual({ source: "nws.cli", subject: `wx.${kind}:${station}:${day}`, value: actualF, unit: "degrees Fahrenheit", detail: {}, url: null, sourceTime: null });
    await getPool().query("ALTER TABLE actuals DISABLE TRIGGER actuals_append_only");
    await getPool().query("UPDATE actuals SET first_seen_at = $2 WHERE id = $1", [a.row.id, new Date(start.getTime() + 30 * 3600_000)]);
    await getPool().query("ALTER TABLE actuals ENABLE TRIGGER actuals_append_only");
  }
}
const snap = (t: Target, bid: number, ask: number, readAt: Date): Snapshot => ({
  venue: t.venue, marketId: t.marketId, readAt, source: "book", yesBid: bid, yesAsk: ask, noBid: 1 - ask, noAsk: 1 - bid, lastPrice: bid,
  yesBidSize: 500, yesAskSize: 500, yesBids: [[bid, 500]], yesAsks: [[ask, 500]], volume: 1000, volume24h: 100, openInterest: 10, status: "open",
});

describe("the forecast's track record, from this tool's own log", () => {
  it("measures each past miss on the forecast as it stood the same hours before the day", async () => {
    // Two forecasts for November 20: 50 F seen 30 hours ahead, then 47 F seen 6 hours ahead. The reading was 46.
    await logDay("tmax", "2026-11-20", 50, 46, 30);
    await saveForecast({ source: "nws.grid", subject: "wx.tmax:KNYC:2026-11-20", value: 47, unit: "degrees Fahrenheit", detail: { station: "KNYC", dayStart: dayStart("2026-11-20", "America/New_York").toISOString(), n: 2 }, url: null, sourceTime: null });
    await getPool().query("ALTER TABLE forecasts DISABLE TRIGGER forecasts_append_only");
    await getPool().query("UPDATE forecasts SET first_seen_at = $1 WHERE value = 47", [new Date(dayStart("2026-11-20", "America/New_York").getTime() - 6 * 3600_000)]);
    await getPool().query("ALTER TABLE forecasts ENABLE TRIGGER forecasts_append_only");
    const now = new Date("2026-12-01T12:00:00Z");
    // A day ahead, only the 50 F forecast existed: the miss was -4. Six hours ahead it was 47: the miss was -1.
    expect(await weatherErrors("tmax", 24, now)).toEqual([-4]);
    expect(await weatherErrors("tmax", 6, now)).toEqual([-1]);
    // Further ahead than any forecast on record: that day cannot be used.
    expect(await weatherErrors("tmax", 40, now)).toEqual([]);
    // Lows are a separate record, and a reading not yet logged at the time is not used.
    expect(await weatherErrors("tmin", 24, now)).toEqual([]);
    expect(await weatherErrors("tmax", 24, new Date("2026-11-20T12:00:00Z"))).toEqual([]);
  });

  it("only logs until the record is long enough, then calls the bucket the forecast makes likely", async () => {
    const K = kalshi();
    const P = poly();
    await saveCatalogue([record(K), record(P)], policy);
    const entries = await loadWeatherMarkets();
    expect(entries.map((e) => e.terms?.subject)).toEqual(["wx.tmax:KNYC:2026-12-02", "wx.tmax:KNYC:2026-12-02"]);
    // 8 PM on December 1 in New York: four hours before December 2 begins there.
    const now = new Date("2026-12-02T01:00:00Z");
    const state: WeatherState = { KNYC: { info: NYC, forecastOkAt: now.getTime() - 60_000 } };
    await logDay("tmax", "2026-12-02", 44.6, null, 10);
    const prices: Record<string, [number, number]> = { [K.marketId]: [0.1, 0.12], [P.marketId]: [0.3, 0.32] };
    setLiveReaderForTests(async (targets) => {
      const out: LiveBooks = { books: new Map(), fees: new Map(), errors: [] };
      for (const t of targets) {
        out.books.set(`${t.venue}|${t.marketId}`, snap(t, prices[t.marketId]![0], prices[t.marketId]![1], new Date(now.getTime() - 1000)));
        out.fees.set(`${t.venue}|${t.marketId}`, t.venue === "kalshi" ? kalshiFeeTerms({ feeType: "quadratic", multiplier: 1 }) : polyusFeeTerms(0.11));
      }
      return out;
    });
    const scan = () => scanWeather(entries, state, {}, () => true, () => now, true);

    // No track record yet: nothing is called, and the reason says so.
    const first = await scan();
    expect(first.calls).toBe(0);
    expect(first.noCall).toEqual({ [`still building the forecast's track record (${WEATHER_RULES.estimate.minAllDays} station-days needed)`]: 2 });
    expect(first.trackRecord).toEqual({ tmax: 0, tmin: 0 });

    // 160 past station-days: the forecast was right within a degree most of the time.
    const misses = [0, 0, 0, 1, -1, 0, 1, -1, 2, -2];
    for (let i = 0; i < 160; i++) {
      const day = new Date(Date.parse("2026-06-01T00:00:00Z") + i * 86_400_000).toISOString().slice(0, 10);
      await logDay("tmax", day, 70, 70 + misses[i % misses.length]!, 30);
    }
    const second = await scan();
    expect(second.trackRecord.tmax).toBe(160);
    expect(second.estimated).toBe(2);
    // Forecast 44.6 with those misses lands on 44 or 45 in 6 cases of 10: far above Kalshi's 11 cents, also above Polymarket's 31.
    expect(second.calls).toBe(2);
    const l = await buildLedger();
    const k = l.calls.find((c) => c.venue === "kalshi")!;
    expect(k).toMatchObject({ desk: "data.weather", side: "yes", yesBid: 0.1, yesAsk: 0.12 });
    expect(k.ourProbYes).toBeCloseTo((96 + 1) / 162, 3);
    expect(k.reasons).toMatch(/pays YES if the high temperature at New York City, Central Park on 2026-12-02 is 44°F to 45°F, as reported by The Weather Company/);
    expect(k.reasons).toMatch(/4 hours before the day begins there, the National Weather Service's forecast put the high at about 45°F and the ensemble's middle value at about 45°F/);
    expect(k.reasons).toMatch(/Over the 160 days this tool has logged for this station, that average ran about right on average/);
    expect(k.reasons).toMatch(/in 96 of 160 cases/);
    expect(k.reasons).toMatch(/can differ by a degree from the Weather Service's own report/);
    expect(k.reasons).not.toContain("~");
    expect(k.extra).toMatchObject({ station: "KNYC", kind: "tmax", day: "2026-12-02", leadHours: 4, hits: 96, stationDays: 160, allStationDays: 160, method: "wx.v2", stationLean: 0 });
    expect(k.sources.map((x) => x.title)).toEqual(expect.arrayContaining([expect.stringMatching(/^Open-Meteo ensemble/), expect.stringMatching(/^National Weather Service forecast/)]));
    expect(l.calls.find((c) => c.venue === "polyus")!.reasons).not.toMatch(/Weather Company/);
    for (const c of l.calls) for (const s of c.sources) expect(new Date(s.firstSeenAt).getTime()).toBeLessThanOrEqual(c.madeAt.getTime());
  });

  it("writes no call while weather calls are stopped, but still works out the estimates", async () => {
    expect(WEATHER_RULES.makeCalls).toBe(false);
    const K = kalshi();
    await saveCatalogue([record(K)], policy);
    const entries = await loadWeatherMarkets();
    const now = new Date("2026-12-02T01:00:00Z");
    const state: WeatherState = { KNYC: { info: NYC, forecastOkAt: now.getTime() - 60_000 } };
    await logDay("tmax", "2026-12-02", 44.6, null, 10);
    for (let i = 0; i < 160; i++) {
      const day = new Date(Date.parse("2026-06-01T00:00:00Z") + i * 86_400_000).toISOString().slice(0, 10);
      await logDay("tmax", day, 70, 70 + [0, 1, -1, 2, -2][i % 5]!, 30);
    }
    const scan = await scanWeather(entries, state, {}, () => true, () => now);
    expect(scan.estimated).toBe(1);
    expect(scan.calls).toBe(0);
    expect(scan.noCall).toEqual({ [CALLS_STOPPED]: 1 });
    expect(await q("SELECT 1 FROM calls")).toHaveLength(0);
  });

  it("replays the estimate on settled markets with only what was known at each look, and scores it against the market", async () => {
    const K = kalshi();
    await saveCatalogue([record(K)], policy);
    const misses = [0, 0, 0, 1, -1, 0, 1, -1, 2, -2];
    for (let i = 0; i < 160; i++) {
      const day = new Date(Date.parse("2026-06-01T00:00:00Z") + i * 86_400_000).toISOString().slice(0, 10);
      await logDay("tmax", day, 70, 70 + misses[i % misses.length]!, 30);
    }
    // December 2: forecast 44.6 seen 30 hours ahead; the reading (44) is logged the next day.
    await logDay("tmax", "2026-12-02", 44.6, 44, 30);
    const start = dayStart("2026-12-02", "America/New_York").getTime();
    const t = { venue: "kalshi" as const, marketId: K.marketId };
    // The book an hour before the 24-hour look says about 11 cents; the one after it (51 cents) is used only by the 12-hour look.
    await saveSnapshots([snap(t, 0.1, 0.12, new Date(start - 25 * 3600_000)), snap(t, 0.5, 0.52, new Date(start - 23 * 3600_000))]);
    await saveResolution({ venue: "kalshi", marketId: K.marketId, outcome: "yes", settlementValue: 1, resolvedAt: new Date(start + 40 * 3600_000).toISOString(), source: "test", venueStatus: "finalized", raw: {} });

    const r = await replayWeather(new Date("2026-12-05T00:00:00Z"));
    expect(r).toMatchObject({ markets: 1, views: 2, scored: 2, noBook: 0, firstDay: "2026-12-02", lastDay: "2026-12-02", estimate: "wx.v2" });
    expect(r.brier.market).toBeCloseTo(((1 - 0.11) ** 2 + (1 - 0.51) ** 2) / 2, 4);
    expect(r.brier.second).toBeCloseTo((1 - 97 / 162) ** 2, 4);
    // The first version averaged in the raw share of ensemble runs in the range (2 of 3 run values land in 44-45).
    expect(r.brier.first).toBeCloseTo((1 - (97 / 162 + 35 / 53) / 2) ** 2, 4);
    // Both would have bought YES at 12 cents (500 shown) at the earlier look, once per market, and it paid: 500 - 60 - the fee.
    expect(r.calls.second).toMatchObject({ calls: 1, won: 1, staked: 60 });
    expect(r.calls.second.pnl).toBeCloseTo(500 - 60 - r.calls.second.fees, 2);
    expect(r.secondBeatsMarket).toBe(true);
    expect(await q("SELECT 1 FROM calls")).toHaveLength(0);
  });

  it("makes no call once the day has begun, too far ahead, or when the station has not been read", async () => {
    await saveCatalogue([record(kalshi())], policy);
    const entries = await loadWeatherMarkets();
    const at = (iso: string, st: WeatherState) => scanWeather(entries, st, {}, () => true, () => new Date(iso));
    const ok = (iso: string): WeatherState => ({ KNYC: { info: NYC, forecastOkAt: new Date(iso).getTime() - 60_000 } });
    // 9 AM on December 2 in New York: the day is under way, and the thermometer already knows more than the forecast.
    expect((await at("2026-12-02T14:00:00Z", ok("2026-12-02T14:00:00Z"))).noCall).toEqual({ "the day has already begun at the station": 1 });
    expect((await at("2026-11-29T14:00:00Z", ok("2026-11-29T14:00:00Z"))).noCall).toEqual({ "too far ahead of the day": 1 });
    expect((await at("2026-12-02T01:00:00Z", { KNYC: { info: NYC, forecastOkAt: new Date("2026-12-01T10:00:00Z").getTime() } })).noCall).toEqual({ "the station's forecast has not been read lately": 1 });
    expect((await at("2026-12-02T01:00:00Z", {})).noCall).toEqual({ "the station has not been set up yet": 1 });
    expect((await at("2026-12-02T01:00:00Z", { KNYC: { setupError: "HTTP 404" } })).noCall).toEqual({ "the station could not be set up": 1 });
    expect((await at("2026-12-02T01:00:00Z", ok("2026-12-02T01:00:00Z"))).noCall).toEqual({ "no forecast for this day yet": 1 });
    expect(await q("SELECT 1 FROM calls")).toHaveLength(0);
    expect(rulesManifest().desks.weather.rules.minHistory).toBe(WEATHER_RULES.minHistory);
  });
});
