import { RUN_SLACK_MS } from "@/lib/schedule";
import { q } from "@/lib/db";
import { latestForecast, saveActual, saveForecast, type ForecastRow } from "@/lib/forecasts";
import { errorText } from "@/lib/health";
import { OutOfTime, type GetOptions } from "@/lib/http";
import { pct } from "@/lib/num";
import type { Range } from "@/desks/data/model";
import { blendMisses, estimateAt, loadWxHistory, type Miss } from "@/desks/data/weatherModel";
import { ENSEMBLE_MODEL, OPEN_METEO_ENSEMBLE, fetchEnsemble } from "@/sources/openmeteo";
import { WEATHER_RULES } from "@/desks/data/weatherRules";
import { callCandidates, type Candidate, type SideChoice } from "@/desks/single";
import {
  dayStart, fetchClimateList, fetchClimateReport, fetchGridTemps, fetchStation, gridUrl, localDay, productUrl,
  type StationInfo, type TempKind,
} from "@/sources/nws";
import type { Snapshot } from "@/venues/types";

// Weather: daily high and low temperature markets against the National
// Weather Service forecast for the same station.
//
// Every forecast is logged when first seen, every reading when the next
// morning's climate report is out. The estimate (src/desks/data/weatherModel.ts)
// blends the Weather Service forecast with the ensemble's middle value,
// corrects for each station's own lean, and takes the spread from the misses
// on record. Calls are stopped since 2026-12-14 (WEATHER_RULES.makeCalls).

const DESK = WEATHER_RULES.desk;

// ---- reading a market's terms ----

export interface WeatherMarket {
  venue: "kalshi" | "polyus";
  marketId: string;
  seriesId: string | null;
  title: string;
  subtitle: string | null;
  rulesPrimary: string | null;
  raw: Record<string, unknown>;
}

export interface WeatherTerms {
  kind: TempKind;
  /** For example "KNYC". */
  stationId: string;
  /** The local calendar day the reading is for. */
  day: string;
  subject: string;
  range: Range;
  needs: string;
  /** Whose reading settles the market, as the rules name it. */
  settledBy: "The Weather Company" | "the National Weather Service's daily climate report";
}

export type WeatherTermsResult = { ok: true; terms: WeatherTerms } | { ok: false; skip: string };

const MONTH3 = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const near = (a: number, b: number) => Math.abs(a - b) < 1e-9;
const deg = (n: number) => `${n}°F`;

function describe(range: Range): string {
  if (range.lo !== null && range.hi !== null) return range.lo === range.hi ? `exactly ${deg(range.lo)}` : `${deg(range.lo)} to ${deg(range.hi)}`;
  if (range.lo !== null) return `${deg(range.lo)} or higher`;
  return `${deg(range.hi!)} or lower`;
}

/** Null when the market is not a daily temperature market the desk reads. */
export function weatherTermsFor(m: WeatherMarket): WeatherTermsResult | null {
  const rules = m.rulesPrimary ?? "";
  if (m.venue === "kalshi") {
    if (!m.seriesId || !new RegExp(WEATHER_RULES.kalshiSeries).test(m.seriesId)) return null;
    const station = new RegExp(WEATHER_RULES.kalshiStation).exec(rules);
    const isMax = /\bmaximum temperature\b/i.test(rules);
    const isMin = /\bminimum temperature\b/i.test(rules);
    if (!station || isMax === isMin) return null; // not a station temperature market (for example an inflation series with a similar name)
    const wantMax = m.seriesId.startsWith("KXHIGH");
    if (wantMax !== isMax) return { ok: false, skip: "the series name and the rules disagree on high or low" };
    const d = /\bfor ([A-Z][a-z]{2}) (\d{1,2}), (20\d\d)\b/.exec(rules);
    const mon = d ? MONTH3.indexOf(d[1]!.toLowerCase()) : -1;
    if (!d || mon < 0) return { ok: false, skip: "the rules do not name the day in the expected form" };
    const day = `${d[3]}-${String(mon + 1).padStart(2, "0")}-${d[2]!.padStart(2, "0")}`;
    if (!/according to The Weather Company/i.test(rules)) return { ok: false, skip: "the rules name a settlement source this desk has not checked" };
    const mk = (m.raw.market ?? {}) as { strike_type?: unknown; floor_strike?: unknown; cap_strike?: unknown };
    const floor = typeof mk.floor_strike === "number" ? mk.floor_strike : null;
    const cap = typeof mk.cap_strike === "number" ? mk.cap_strike : null;
    const label = (m.subtitle ?? "").trim();
    let range: Range | null = null;
    // The label must agree with the venue's structured strike.
    const between = /^(-?\d+)° to (-?\d+)°$/.exec(label);
    const above = /^(-?\d+)° or above$/.exec(label);
    const below = /^(-?\d+)° or below$/.exec(label);
    if (mk.strike_type === "between" && between && floor !== null && cap !== null && near(floor, Number(between[1])) && near(cap, Number(between[2]))) {
      range = { lo: floor, hi: cap };
    } else if (mk.strike_type === "greater" && above && floor !== null && near(floor + 1, Number(above[1]))) {
      range = { lo: floor + 1, hi: null };
    } else if (mk.strike_type === "less" && below && cap !== null && near(cap - 1, Number(below[1]))) {
      range = { lo: null, hi: cap - 1 };
    }
    if (!range) return { ok: false, skip: "the label and the venue's strike do not agree, or are not in a form this desk reads" };
    const kind: TempKind = isMax ? "tmax" : "tmin";
    const stationId = `K${station[1]}`;
    return { ok: true, terms: { kind, stationId, day, subject: `wx.${kind}:${stationId}:${day}`, range, needs: describe(range), settledBy: "The Weather Company" } };
  }

  const slug = new RegExp(WEATHER_RULES.polyusSlug).exec(m.marketId);
  if (!slug) return null;
  const station = new RegExp(WEATHER_RULES.polyusStation).exec(rules);
  if (!station) return { ok: false, skip: "the rules do not name the station" };
  if (!/National Weather Service's Climatological Report \(Daily\)/i.test(rules)) return { ok: false, skip: "the rules name a settlement source this desk has not checked" };
  const day = slug[2]!;
  if (!rules.includes(day)) return { ok: false, skip: "the day in the market id is not the day in the rules" };
  const wantMax = slug[1] === "high";
  if (wantMax !== /\bhighest temperature\b/i.test(rules) || wantMax === /\blowest temperature\b/i.test(rules)) {
    return { ok: false, skip: "the market id and the rules disagree on high or low" };
  }
  const label = typeof m.raw.title === "string" ? m.raw.title.trim() : "";
  const between = /^(-?\d+) to (-?\d+)$/.exec(label);
  const above = /^(-?\d+) or above$/.exec(label);
  const below = /^(-?\d+) or below$/.exec(label);
  const range: Range | null = between
    ? { lo: Number(between[1]), hi: Number(between[2]) }
    : above
      ? { lo: Number(above[1]), hi: null }
      : below
        ? { lo: null, hi: Number(below[1]) }
        : null;
  if (!range || (range.lo !== null && range.hi !== null && range.hi < range.lo)) return { ok: false, skip: `the outcome label "${label}" is not one this desk reads` };
  const kind: TempKind = wantMax ? "tmax" : "tmin";
  return {
    ok: true,
    terms: { kind, stationId: station[1]!, day, subject: `wx.${kind}:${station[1]}:${day}`, range, needs: describe(range), settledBy: "the National Weather Service's daily climate report" },
  };
}

export interface WeatherEntry {
  market: WeatherMarket;
  terms: WeatherTerms | null;
  skip: string | null;
}

export async function loadWeatherMarkets(): Promise<WeatherEntry[]> {
  const rows = await q<{ venue: "kalshi" | "polyus"; market_id: string; series_id: string | null; title: string; subtitle: string | null; rules_primary: string | null; raw: Record<string, unknown> }>(
    `SELECT m.venue, m.market_id, v.series_id, v.title, v.subtitle, v.rules_primary, v.raw
     FROM markets m JOIN market_versions v ON v.id = m.latest_version_id
     WHERE NOT m.resolved AND m.tradable_in_mi
       AND (m.status IS NULL OR m.status IN ('active','open','MARKET_STATUS_OPEN'))
       AND (m.close_time IS NULL OR m.close_time > now())
       AND ((m.venue = 'kalshi' AND v.series_id ~ $1) OR (m.venue = 'polyus' AND m.market_id ~ $2))`,
    [WEATHER_RULES.kalshiSeries, WEATHER_RULES.polyusSlug],
  );
  const out: WeatherEntry[] = [];
  for (const r of rows) {
    const market: WeatherMarket = { venue: r.venue, marketId: r.market_id, seriesId: r.series_id, title: r.title, subtitle: r.subtitle, rulesPrimary: r.rules_primary, raw: r.raw ?? {} };
    const t = weatherTermsFor(market);
    if (!t) continue;
    out.push(t.ok ? { market, terms: t.terms, skip: null } : { market, terms: null, skip: t.skip });
  }
  return out;
}

// ---- stations, forecasts and readings ----

export interface StationState {
  info?: StationInfo;
  /** When the station's details, forecast and climate reports were last tried and last read. */
  setupTriedAt?: number;
  setupError?: string;
  forecastTriedAt?: number;
  forecastOkAt?: number;
  reportsTriedAt?: number;
  /** Issue time of the newest climate report already read. */
  lastReportAt?: string;
}

export type WeatherState = Record<string, StationState>;

export interface WeatherReads {
  stations: number;
  forecastsRead: number;
  forecastsNew: number;
  /** Open-Meteo ensemble days read, and how many were new or changed. */
  ensembleRead: number;
  ensembleNew: number;
  reportsRead: number;
  readingsNew: number;
  errors: string[];
}

const DAY_MS = 86_400_000;

/**
 * Read what is due for each station the markets name: its details (once),
 * its forecast, and any new climate reports. Stations that do not fit in this
 * run are taken first next time. A failure is recorded and the rest carry on.
 */
export async function readWeather(state: WeatherState, stationIds: string[], opts: GetOptions, hasTime: () => boolean, now: number = Date.now()): Promise<WeatherReads> {
  const out: WeatherReads = { stations: stationIds.length, forecastsRead: 0, forecastsNew: 0, ensembleRead: 0, ensembleNew: 0, reportsRead: 0, readingsNew: 0, errors: [] };
  const fail = (e: unknown, what: string) => {
    if (e instanceof OutOfTime) throw e;
    out.errors.push(`${what}: ${errorText(e)}`);
  };
  // Longest-waiting first.
  const order = [...stationIds].sort((a, b) => (state[a]?.forecastTriedAt ?? 0) - (state[b]?.forecastTriedAt ?? 0));
  for (const id of order) {
    if (!hasTime()) break;
    const st = (state[id] ??= {});
    if (!st.info) {
      if (st.setupTriedAt && now - st.setupTriedAt < DAY_MS) continue; // a station that could not be set up is retried daily
      st.setupTriedAt = now;
      try {
        st.info = await fetchStation(id, opts);
        delete st.setupError;
      } catch (e) {
        st.setupError = errorText(e);
        fail(e, `station ${id}`);
        continue;
      }
    }
    const info = st.info;
    if (!st.forecastTriedAt || now - st.forecastTriedAt >= WEATHER_RULES.readEveryMinutes * 60_000 - RUN_SLACK_MS) {
      st.forecastTriedAt = now;
      try {
        const temps = await fetchGridTemps(info, opts);
        const today = localDay(new Date(now), info.timeZone);
        const last = localDay(new Date(now + WEATHER_RULES.daysAhead * DAY_MS), info.timeZone);
        for (const t of temps) {
          if (t.day < today || t.day > last) continue;
          out.forecastsRead += 1;
          const r = await saveForecast({
            source: "nws.grid",
            subject: `wx.${t.kind}:${id}:${t.day}`,
            value: t.valueF,
            unit: "degrees Fahrenheit",
            // The source's own update time is left out on purpose: a row is a change in the forecast, not a re-issue of the same one.
            detail: { station: id, validTime: t.validTime, partial: t.partial, dayStart: dayStart(t.day, info.timeZone).toISOString() },
            url: gridUrl(info),
            sourceTime: null,
          });
          if (r.isNew) out.forecastsNew += 1;
        }
        st.forecastOkAt = Date.now();
      } catch (e) {
        fail(e, `forecast for ${id}`);
      }
      // The second input: every Open-Meteo ensemble member at the station's own position and local day.
      try {
        const ens = await fetchEnsemble(info.lat, info.lon, info.timeZone, WEATHER_RULES.daysAhead + 1, opts);
        const today = localDay(new Date(now), info.timeZone);
        for (const d of ens) {
          if (d.day < today) continue;
          for (const kind of ["tmax", "tmin"] as const) {
            const members = d[kind].map((x) => Math.round(x * 10) / 10);
            if (members.length === 0) continue;
            out.ensembleRead += 1;
            const r = await saveForecast({
              source: "openmeteo.ensemble",
              subject: `wx.${kind}:${id}:${d.day}`,
              value: Math.round((members.reduce((a, b) => a + b, 0) / members.length) * 10) / 10,
              unit: "degrees Fahrenheit (ensemble mean)",
              detail: { station: id, model: ENSEMBLE_MODEL, members },
              url: OPEN_METEO_ENSEMBLE,
              sourceTime: null,
            });
            if (r.isNew) out.ensembleNew += 1;
          }
        }
      } catch (e) {
        fail(e, `ensemble for ${id}`);
      }
    }
    if (!st.reportsTriedAt || now - st.reportsTriedAt >= WEATHER_RULES.reportsEveryMinutes * 60_000 - RUN_SLACK_MS) {
      st.reportsTriedAt = now;
      try {
        const list = await fetchClimateList(id.slice(1), opts);
        const fresh = list
          .filter((x) => (!st.lastReportAt || x.issuanceTime > st.lastReportAt) && now - Date.parse(x.issuanceTime) < 4 * DAY_MS)
          .sort((a, b) => (a.issuanceTime < b.issuanceTime ? -1 : 1));
        for (const item of fresh) {
          if (!hasTime()) break;
          const rep = await fetchClimateReport(item.id, opts);
          out.reportsRead += 1;
          // Only the report that covers the whole day counts as the reading.
          if (rep.complete) {
            for (const [kind, value] of [["tmax", rep.maxF], ["tmin", rep.minF]] as const) {
              if (value === null) continue;
              const r = await saveActual({
                source: "nws.cli",
                subject: `wx.${kind}:${id}:${rep.day}`,
                value,
                unit: "degrees Fahrenheit",
                detail: { station: id, product: item.id },
                url: productUrl(item.id),
                sourceTime: new Date(item.issuanceTime),
              });
              if (r.isNew) out.readingsNew += 1;
            }
          }
          st.lastReportAt = item.issuanceTime;
        }
      } catch (e) {
        fail(e, `climate reports for ${id}`);
      }
    }
  }
  return out;
}

// ---- the track record, from this tool's own log ----

/**
 * Past misses for one kind of reading: for every day whose reading is in, the
 * reading minus the forecast as it stood `leadHours` before that day began.
 * All stations together. Only readings already logged by `at` are used.
 */
export async function weatherErrors(kind: TempKind, leadHours: number, at: Date): Promise<number[]> {
  const rows = await q<{ err: number }>(
    `SELECT (a.value - f.value)::float8 AS err
     FROM (SELECT DISTINCT ON (subject) subject, value FROM actuals
           WHERE source = 'nws.cli' AND subject LIKE $1 AND first_seen_at <= $3 ORDER BY subject, id DESC) a
     JOIN LATERAL (
       SELECT value FROM forecasts f
       WHERE f.source = 'nws.grid' AND f.subject = a.subject
         AND f.first_seen_at <= (f.detail->>'dayStart')::timestamptz - make_interval(hours => $2::int)
       ORDER BY f.id DESC LIMIT 1
     ) f ON true
     ORDER BY 1`,
    [`wx.${kind}:%`, Math.max(0, Math.floor(leadHours)), at],
  );
  return rows.map((r) => Math.round(r.err * 10) / 10);
}

// ---- from forecast to calls ----

export interface WeatherScan {
  markets: number;
  skippedTerms: Record<string, number>;
  estimated: number;
  looked: number;
  calls: number;
  repeats: number;
  noCall: Record<string, number>;
  /** Forecast-and-reading pairs on record, by kind, at a one-day lead. */
  trackRecord: Record<TempKind, number>;
  errors: string[];
}

const cents = (p: number | null | undefined) => (p === null || p === undefined ? "no price" : `${Math.round(p * 100)} cents`);
const hoursText = (h: number) => `${h} hour${h === 1 ? "" : "s"}`;

export function weatherReasons(
  t: WeatherTerms,
  station: StationInfo,
  lead: number,
  r: { p: number; forecast: number; nws: number; ensMean: number; lean: number; stationDays: number; allDays: number; hits: number },
  snap: Snapshot,
  c: SideChoice,
): string {
  const what = t.kind === "tmax" ? "high" : "low";
  const mid = snap.yesBid !== null && snap.yesAsk !== null ? (snap.yesBid + snap.yesAsk) / 2 : null;
  const leanText = Math.abs(r.lean) < 0.05 ? "about right on average" : `about ${Math.abs(r.lean).toFixed(1)}°F too ${r.lean > 0 ? "low" : "high"} on average`;
  return [
    `This market pays YES if the ${what} temperature at ${station.name} on ${t.day} is ${t.needs}, as reported by ${t.settledBy}.`,
    `${hoursText(lead)} before the day begins there, the National Weather Service's forecast put the ${what} at about ${r.nws.toFixed(0)}°F and the ensemble's middle value at about ${r.ensMean.toFixed(0)}°F; their average is about ${r.forecast.toFixed(0)}°F.`,
    `Over the ${r.stationDays} days this tool has logged for this station, that average ran ${leanText}, so the estimate is moved by that much.`,
    `Going by how far off it was at the same distance on ${r.allDays} station-days at all stations, the reading would be ${t.needs} in ${r.hits} of ${r.allDays} cases, which makes YES about ${pct(r.p)} likely.`,
    `The market's price for YES was about ${cents(mid)} (bid ${cents(snap.yesBid)}, ask ${cents(snap.yesAsk)}).`,
    `Buying ${c.side.toUpperCase()} at about ${cents(c.fill.avgPrice)} a contract costs less than our estimate once the fee is counted, leaving about ${((c.edge ?? 0) * 100).toFixed(1)} cents a contract on ${c.fill.contracts} contracts.`,
    t.settledBy === "The Weather Company" ? "This market settles on The Weather Company's reading, which can differ by a degree from the Weather Service's own report." : "",
    "A forecast is an estimate and can be wrong.",
  ]
    .filter(Boolean)
    .join(" ");
}

export const CALLS_STOPPED = "weather calls are stopped while the estimate is rebuilt";

export async function scanWeather(
  entries: WeatherEntry[],
  state: WeatherState,
  opts: GetOptions,
  hasTime: () => boolean,
  clock: () => Date = () => new Date(),
  makeCalls: boolean = WEATHER_RULES.makeCalls,
): Promise<WeatherScan> {
  const now = clock();
  const out: WeatherScan = {
    markets: entries.length, skippedTerms: {}, estimated: 0, looked: 0, calls: 0, repeats: 0, noCall: {},
    trackRecord: { tmax: 0, tmin: 0 },
    errors: [],
  };
  const hist = await loadWxHistory(now);
  const missCache = new Map<string, Miss[]>();
  const missesFor = (kind: TempKind, leadHours: number) => {
    const k = `${kind}|${leadHours}`;
    if (!missCache.has(k)) missCache.set(k, blendMisses(hist, kind, leadHours, now.getTime()));
    return missCache.get(k)!;
  };
  out.trackRecord = { tmax: missesFor("tmax", 24).length, tmin: missesFor("tmin", 24).length };
  const note = (why: string) => {
    out.noCall[why] = (out.noCall[why] ?? 0) + 1;
  };
  const samples = new Map<string, number[]>();
  const forecasts = new Map<string, ForecastRow | null>();
  const cands: Candidate[] = [];

  for (const e of entries) {
    if (!e.terms) {
      const why = e.skip ?? "terms not read";
      out.skippedTerms[why] = (out.skippedTerms[why] ?? 0) + 1;
      continue;
    }
    const t = e.terms;
    const st = state[t.stationId];
    if (!st?.info) {
      note(st?.setupError ? "the station could not be set up" : "the station has not been set up yet");
      continue;
    }
    const info = st.info;
    const lead = (dayStart(t.day, info.timeZone).getTime() - now.getTime()) / 3600_000;
    if (lead <= 0) {
      note("the day has already begun at the station");
      continue;
    }
    if (lead > WEATHER_RULES.maxLeadHours) {
      note("too far ahead of the day");
      continue;
    }
    if (!st.forecastOkAt || now.getTime() - st.forecastOkAt > WEATHER_RULES.sourceMaxSilenceHours * 3600_000) {
      note("the station's forecast has not been read lately");
      continue;
    }
    if (!forecasts.has(t.subject)) forecasts.set(t.subject, await latestForecast("nws.grid", t.subject, now));
    const f = forecasts.get(t.subject);
    if (!f || f.value === null) {
      note("no forecast for this day yet");
      continue;
    }
    const leadHours = Math.floor(lead);
    const day = { subject: t.subject, station: t.stationId, kind: t.kind, dayStart: dayStart(t.day, info.timeZone).getTime() };
    const est = estimateAt(hist, day, t.range, now.getTime(), missesFor(t.kind, leadHours));
    if (!est.ok) {
      note(est.why);
      continue;
    }
    const r = est;
    out.estimated += 1;
    cands.push({
      target: e.market,
      desk: DESK,
      p: r.p,
      call: (snap, choice) => ({
        desk: DESK,
        ourProbYes: Math.round(r.p * 1e4) / 1e4,
        reasons: weatherReasons(t, info, leadHours, r, snap, choice),
        sources: [
          { title: `National Weather Service forecast for ${info.name}, ${t.kind === "tmax" ? "high" : "low"} on ${t.day}`, url: f.url, firstSeenAt: f.firstSeenAt.toISOString() },
          { title: `Open-Meteo ensemble (${ENSEMBLE_MODEL}) for ${info.name}, ${t.kind === "tmax" ? "high" : "low"} on ${t.day}`, url: OPEN_METEO_ENSEMBLE, firstSeenAt: new Date(r.ensSeenAt).toISOString() },
        ],
        extra: {
          subject: t.subject, station: t.stationId, kind: t.kind, day: t.day, range: t.range, needs: t.needs, settledBy: t.settledBy,
          forecastId: f.id, forecastValue: f.value, forecastFirstSeenAt: f.firstSeenAt.toISOString(), leadHours,
          method: WEATHER_RULES.estimate.version,
          blendedForecast: Math.round(r.forecast * 10) / 10, nwsForecast: r.nws, ensembleMean: r.ensMean,
          stationLean: Math.round(r.lean * 100) / 100, stationDays: r.stationDays, allStationDays: r.allDays, hits: r.hits,
          minEdge: WEATHER_RULES.minEdgePerContract, referenceStake: WEATHER_RULES.referenceStake,
        },
      }),
    });
  }

  if (!makeCalls) {
    if (cands.length) out.noCall[CALLS_STOPPED] = cands.length;
    return out;
  }
  const res = await callCandidates(
    cands,
    {
      minEdge: WEATHER_RULES.minEdgePerContract, stake: WEATHER_RULES.referenceStake,
      callAgainWhenEstimateMovesBy: WEATHER_RULES.callAgainWhenEstimateMovesBy, repeatEveryMinutes: WEATHER_RULES.repeatEveryMinutes,
    },
    opts,
    hasTime,
    clock,
  );
  out.looked = res.looked;
  out.calls = res.calls;
  out.repeats = res.repeats;
  out.errors.push(...res.errors);
  for (const [why, n] of Object.entries(res.noCall)) out.noCall[why] = (out.noCall[why] ?? 0) + n;
  return out;
}
