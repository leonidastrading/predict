import { RUN_SLACK_MS } from "@/lib/schedule";
import { q } from "@/lib/db";
import { saveActual, latestForecast, saveForecast, type ForecastRow } from "@/lib/forecasts";
import { errorText, logFallback } from "@/lib/health";
import { OutOfTime, type GetOptions } from "@/lib/http";
import { pct } from "@/lib/num";
import { etDay } from "@/lib/time";
import { probFromPercentiles, probFromTrackRecord } from "@/desks/data/model";
import { DATA_RULES, FAMILY_DESK, INDICATORS, KALSHI_SERIES, POLYUS_SLUGS, type Family, type Indicator } from "@/desks/data/rules";
import { termsFor, type MarketTerms, type TermsMarket } from "@/desks/data/terms";
import { callCandidates, type SideChoice } from "@/desks/single";
import { CFLMI_PAGE, fetchUnrateForecast } from "@/sources/chicagofed";
import { CLEVELAND_PAGE, MEASURES, daysBetween, errorSample, fetchNowcastFile, liveNowcasts, withFirstReleases, type Change, type NowcastMonth } from "@/sources/clevelandfed";
import { GDPNOW_PAGE, fetchGdpNow } from "@/sources/gdpnow";
import { FIRST_RELEASE_SERIES, FRED_KEY, FRED_SERIES, changesFromVintage, fetchFredAsOf, fetchFredFirstReleases } from "@/sources/apis";
import { MPT_PAGE, NYFED_PAGE, fetchGdpNowHistory, fetchMpt, fetchNyFed, gdpNowErrorsByDays } from "@/sources/fedfiles";
import type { Snapshot } from "@/venues/types";

// The data and forecasts desk. It reads public forecasts (logging each one
// the moment it is first seen), reads each market's exact terms, turns the
// forecast into a probability with the rules in model.ts, and makes a call
// when that probability beats the market's price by more than fees and the
// smallest edge it accepts.

export type SourceName = keyof typeof DATA_RULES.readEveryMinutes;
export const SOURCE_HEALTH: Record<SourceName, string> = {
  "clevelandfed.nowcast": "data.clevelandfed",
  "chicagofed.cflmi": "data.chicagofed",
  "atlantafed.gdpnow": "data.gdpnow",
  "atlantafed.gdpnow.history": "data.gdpnow",
  "nyfed.nowcast": "data.nyfed",
  "atlantafed.mpt": "data.mpt",
  "fred.releases": "data.fred",
  "alfred.inflation": "data.fred",
};

export interface DataMarket {
  market: TermsMarket;
  terms: MarketTerms | null;
  skip: string | null;
}

interface MarketDbRow {
  venue: "kalshi" | "polyus";
  market_id: string;
  series_id: string | null;
  title: string;
  subtitle: string | null;
  rules_primary: string | null;
  close_time: Date | null;
  raw: Record<string, unknown>;
}

/** Every open market the desk reads, with its terms or the reason it is skipped. */
/** Open data markets; `at` is the moment of the read (tests pass a fixed one). */
export async function loadDataMarkets(at: Date = new Date()): Promise<DataMarket[]> {
  const rows = await q<MarketDbRow>(
    `SELECT m.venue, m.market_id, v.series_id, v.title, v.subtitle, v.rules_primary, v.close_time, v.raw
     FROM markets m JOIN market_versions v ON v.id = m.latest_version_id
     WHERE NOT m.resolved AND m.tradable_in_mi
       AND (m.status IS NULL OR m.status IN ('active','open','MARKET_STATUS_OPEN'))
       AND (m.close_time IS NULL OR m.close_time > $3)
       AND ((m.venue = 'kalshi' AND v.series_id = ANY($1::text[])) OR (m.venue = 'polyus' AND m.market_id ~ ANY($2::text[])))`,
    [Object.keys(KALSHI_SERIES), POLYUS_SLUGS.map((s) => s.pattern), at],
  );
  const out: DataMarket[] = [];
  for (const r of rows) {
    const market: TermsMarket = {
      venue: r.venue, marketId: r.market_id, seriesId: r.series_id, title: r.title, subtitle: r.subtitle,
      rulesPrimary: r.rules_primary, closeTime: r.close_time ? new Date(r.close_time) : null, raw: r.raw ?? {},
    };
    const t = termsFor(market);
    if (!t) continue;
    out.push(t.ok ? { market, terms: t.terms, skip: null } : { market, terms: null, skip: t.skip });
  }
  return out;
}

// ---- reading the sources ----

const CLEVELAND_SUBJECT: Record<(typeof MEASURES)[number], string> = { cpi: "us.cpi", corecpi: "us.corecpi", pce: "us.pce", corepce: "us.corepce" };
const round4 = (n: number) => Math.round(n * 1e4) / 1e4;

/** One stored forecast per measure and live month, with the nowcast's track record at today's distance from the release. */
export function clevelandForecasts(change: Change, months: NowcastMonth[], releaseDays: Map<string, string>, today: string) {
  const out = [];
  for (const measure of MEASURES) {
    for (const live of liveNowcasts(months, measure, today)) {
      const subject = `${CLEVELAND_SUBJECT[measure]}.${change}:${live.month}`;
      const releaseDay = releaseDays.get(subject) ?? null;
      const daysToRelease = releaseDay ? daysBetween(today, releaseDay) : null;
      const errors = daysToRelease !== null && daysToRelease > 0 ? errorSample(months, measure, daysToRelease).map(round4).sort((a, b) => a - b) : null;
      out.push({
        source: "clevelandfed.nowcast",
        subject,
        value: round4(live.value),
        unit: change === "mom" ? "percent change over the month" : "percent change over twelve months",
        detail: { asOf: live.asOf, updated: live.updated, releaseDay, daysToRelease, errors, pastReleases: errors?.length ?? null },
        url: CLEVELAND_PAGE,
        sourceTime: null,
      });
    }
  }
  return out;
}

async function readCleveland(opts: GetOptions, markets: DataMarket[]): Promise<string> {
  // The release day of each figure comes from the markets that settle on it.
  const releaseDays = new Map<string, string>();
  for (const m of markets) {
    if (!m.terms) continue;
    const have = releaseDays.get(m.terms.subject);
    if (!have || m.terms.releaseDay < have) releaseDays.set(m.terms.subject, m.terms.releaseDay);
  }
  const today = etDay();
  let stored = 0;
  let fresh = 0;
  const first = await firstReleases();
  let replaced = 0;
  let fellBack = 0;
  const diffs: number[] = [];
  for (const change of ["mom", "yoy"] as const) {
    // The nowcast's misses are measured against first releases (ALFRED vintages), not revised figures.
    const fr = withFirstReleases(await fetchNowcastFile(change, opts), (measure, month) => first.get(`${measure}|${change}|${month}`) ?? null);
    replaced += fr.replaced;
    fellBack += fr.fellBack;
    diffs.push(...fr.diffs);
    const months = fr.months;
    for (const f of clevelandForecasts(change, months, releaseDays, today)) {
      stored += 1;
      if ((await saveForecast(f)).isNew) fresh += 1;
    }
  }
  if (fellBack > 0) {
    await logFallback(
      "data.clevelandfed",
      `${fellBack} published figure(s) had no first release on file; the nowcast file's own figure was used for those`,
    );
  }
  const sorted = [...diffs].sort((a, b) => a - b);
  const gap = sorted.length ? `; first release vs the file's figure: median gap ${sorted[Math.floor(sorted.length / 2)]}, largest ${sorted[sorted.length - 1]} points` : "";
  return `${stored} nowcast(s) read, ${fresh} new or changed; track record against ${replaced} first release(s), ${fellBack} fallback(s)${gap}`;
}

/** First releases on file: "measure|mom|2026-10" -> the value and the vintage day it was first published. */
async function firstReleases(): Promise<Map<string, { day: string; value: number }>> {
  const rows = await q<{ subject: string; value: string; detail: { vintageDate?: string } }>(
    `SELECT DISTINCT ON (subject) subject, value::text, detail FROM actuals WHERE source = 'alfred' ORDER BY subject, id DESC`,
  );
  const bySeries = new Map<string, string>(Object.entries(FIRST_RELEASE_SERIES).map(([m, id]) => [id, m]));
  const out = new Map<string, { day: string; value: number }>();
  for (const r of rows) {
    const [series, units, date] = r.subject.split(":");
    const measure = bySeries.get(series ?? "");
    const change = units === "pch" ? "mom" : units === "pc1" ? "yoy" : null;
    if (!measure || !change || !date || !r.detail.vintageDate) continue;
    out.set(`${measure}|${change}|${date.slice(0, 7)}`, { day: r.detail.vintageDate, value: Number(r.value) });
  }
  return out;
}

/**
 * ALFRED: the first release of each inflation figure as a percent change,
 * with its vintage date, logged as an actual. FRED_API_KEY is needed.
 */
async function readFirstReleases(opts: GetOptions): Promise<string> {
  if (!process.env[FRED_KEY]?.trim()) throw new Error(`waiting for ${FRED_KEY} to be set in Vercel`);
  // Months already done, so each run only works on what is new (a backlog clears over a few runs).
  const done = new Set(
    (await q<{ subject: string }>(`SELECT DISTINCT subject FROM actuals WHERE source = 'alfred' AND subject LIKE '%:pch:%'`)).map((r) => r.subject),
  );
  const started = Date.now();
  let fresh = 0;
  let left = 0;
  for (const [measure, id] of Object.entries(FIRST_RELEASE_SERIES)) {
    // Each month's first release, with the day it came out (levels; output_type 4).
    const firsts = await fetchFredFirstReleases(id, opts, process.env, ALFRED_MONTHS, "lin");
    for (const o of firsts) {
      if (o.value === null || done.has(`${id}:pch:${o.date}`)) continue;
      if (Date.now() - started > ALFRED_BUDGET_MS) {
        left += 1;
        continue;
      }
      const month = o.date.slice(0, 7);
      const [y, m] = month.split("-").map(Number) as [number, number];
      const from = `${y - 1}-${String(m).padStart(2, "0")}-01`;
      const asOf = await fetchFredAsOf(id, o.realtimeStart, from, o.date, opts);
      const ch = changesFromVintage(asOf, month);
      for (const [units, value] of [["pch", ch.pch], ["pc1", ch.pc1]] as const) {
        if (value === null) continue;
        const r = await saveActual({
          source: "alfred",
          subject: `${id}:${units}:${o.date}`,
          value,
          unit: units === "pch" ? `${measure}, percent change over the month, first release` : `${measure}, percent change over twelve months, first release`,
          detail: { vintageDate: o.realtimeStart, release: "initial", computedFrom: "levels of the first-release vintage" },
          url: `https://alfred.stlouisfed.org/series?seid=${id}`,
          sourceTime: new Date(`${o.realtimeStart}T12:00:00Z`),
        });
        if (r.isNew) fresh += 1;
      }
    }
  }
  return `${fresh} first-release change(s) logged${left ? `, ${left} month(s) left for the next run` : ", none left"}`;
}

/** How many past months of first releases to keep, and how long one run may spend on them. */
const ALFRED_MONTHS = 120;
const ALFRED_BUDGET_MS = 20_000;

async function readChicago(opts: GetOptions): Promise<string> {
  const f = await fetchUnrateForecast(opts);
  const r = await saveForecast({
    source: "chicagofed.cflmi",
    subject: `us.unrate:${f.month}`,
    value: f.quantiles[50],
    unit: "percent",
    detail: { release: f.release, quantiles: f.quantiles, referenceWeek: f.referenceWeek, transmitted: f.transmitted },
    url: CFLMI_PAGE,
    sourceTime: null,
  });
  return `${f.release} forecast for ${f.month}: ${f.quantiles[50]}%${r.isNew ? " (new)" : ""}`;
}

async function readGdpNow(opts: GetOptions): Promise<string> {
  const g = await fetchGdpNow(opts);
  const r = await saveForecast({
    source: "atlantafed.gdpnow",
    subject: `us.gdp.saar:${g.quarter}`,
    value: g.value,
    unit: "percent, annual rate",
    detail: { asOfText: g.asOfText },
    url: GDPNOW_PAGE,
    sourceTime: g.published,
  });
  return `${g.quarter}: ${g.value}%${r.isNew ? " (new)" : ""}`;
}

async function readGdpNowHistory(opts: GetOptions): Promise<string> {
  const h = await fetchGdpNowHistory(opts);
  const today = etDay();
  const byDays = gdpNowErrorsByDays(h, today, DATA_RULES.maxDaysBeforeRelease.gdp);
  const quarters = h.quarters.filter((q) => q.release < today).length;
  const r = await saveForecast({
    source: "atlantafed.gdpnow.history",
    subject: "us.gdp.saar:errors",
    value: quarters,
    unit: "past quarters",
    detail: { byDays, latestQuarter: h.quarters[0]?.quarter ?? null, updates: h.updates.length },
    url: GDPNOW_PAGE,
    sourceTime: null,
  });
  return `${quarters} past quarter(s), ${h.updates.length} update(s)${r.isNew ? " (new)" : ""}`;
}

async function readNyFed(opts: GetOptions): Promise<string> {
  const all = await fetchNyFed(opts);
  const recent = all.slice(-2);
  let fresh = 0;
  for (const n of recent) {
    const r = await saveForecast({
      source: "nyfed.nowcast",
      subject: `us.gdp.saar:${n.quarter}`,
      value: n.value,
      unit: "percent, annual rate",
      detail: { asOf: n.day },
      url: NYFED_PAGE,
      sourceTime: new Date(`${n.day}T12:00:00Z`),
    });
    if (r.isNew) fresh += 1;
  }
  return recent.map((n) => `${n.quarter}: ${n.value}% as of ${n.day}`).join("; ") + (fresh ? ` (${fresh} new)` : "");
}

/**
 * Logged only. The tracker gives the chances for average 3-month SOFR over
 * windows that each span more than one FOMC meeting, so it cannot be read as
 * the target rate after a single meeting, which is what the rate markets ask.
 */
async function readMpt(opts: GetOptions): Promise<string> {
  const windows = await fetchMpt(opts);
  let fresh = 0;
  for (const w of windows) {
    const mean = w.stats["Rate: mean"];
    const r = await saveForecast({
      source: "atlantafed.mpt",
      subject: `sofr.3m:${w.windowStart}`,
      value: typeof mean === "number" ? Math.round(mean) / 100 : null,
      unit: "percent (average 3-month SOFR over the window)",
      detail: { observed: w.date, targetRange: w.targetRange, probabilities: w.probabilities, stats: w.stats },
      url: MPT_PAGE,
      sourceTime: new Date(`${w.date}T21:00:00Z`),
    });
    if (r.isNew) fresh += 1;
  }
  return `${windows.length} window(s) as of ${windows[0]?.date ?? "no date"}${fresh ? ` (${fresh} new)` : ""}`;
}

/**
 * The released figures, first releases only (FRED output_type 4), logged as
 * actuals with the day FRED first carried each one. Inputs for scoring and
 * for the payrolls desk; nothing here makes a call yet.
 */
async function readFred(opts: GetOptions): Promise<string> {
  if (!process.env[FRED_KEY]?.trim()) throw new Error(`waiting for ${FRED_KEY} to be set in Vercel`);
  let fresh = 0;
  let read = 0;
  for (const s of FRED_SERIES) {
    const obs = await fetchFredFirstReleases(s.id, opts, process.env, 3);
    read += 1;
    for (const o of obs) {
      if (o.value === null) continue;
      const r = await saveActual({
        source: "fred",
        subject: `${s.id}:${o.date}`,
        value: o.value,
        unit: s.what,
        detail: { firstReleasedOn: o.realtimeStart, release: "initial" },
        url: `https://fred.stlouisfed.org/series/${s.id}`,
        sourceTime: new Date(`${o.realtimeStart}T12:00:00Z`),
      });
      if (r.isNew) fresh += 1;
    }
  }
  return `${read} series read, ${fresh} new figure(s)`;
}

export interface SourceState {
  triedAt?: number;
  okAt?: number;
}

export interface SourceRead {
  source: SourceName;
  ok: boolean;
  note: string;
}

/** Read each source that is due. A failure is reported, never swallowed; the others are still read. */
export async function readSources(
  state: Partial<Record<SourceName, SourceState>>,
  markets: DataMarket[],
  opts: GetOptions,
  now: number = Date.now(),
): Promise<SourceRead[]> {
  const readers: Record<SourceName, () => Promise<string>> = {
    "clevelandfed.nowcast": () => readCleveland(opts, markets),
    "chicagofed.cflmi": () => readChicago(opts),
    "atlantafed.gdpnow": () => readGdpNow(opts),
    "atlantafed.gdpnow.history": () => readGdpNowHistory(opts),
    "nyfed.nowcast": () => readNyFed(opts),
    "atlantafed.mpt": () => readMpt(opts),
    "fred.releases": () => readFred(opts),
    "alfred.inflation": () => readFirstReleases(opts),
  };
  const out: SourceRead[] = [];
  for (const source of Object.keys(readers) as SourceName[]) {
    const st = (state[source] ??= {});
    // A source whose last read failed is tried again sooner than its usual interval.
    const lastFailed = st.triedAt !== undefined && (st.okAt === undefined || st.okAt < st.triedAt);
    const everyMin = lastFailed ? Math.min(DATA_RULES.retryFailedAfterMinutes, DATA_RULES.readEveryMinutes[source]) : DATA_RULES.readEveryMinutes[source];
    if (st.triedAt && now - st.triedAt < everyMin * 60_000 - RUN_SLACK_MS) continue;
    st.triedAt = now;
    try {
      const note = await readers[source]();
      st.okAt = Date.now();
      out.push({ source, ok: true, note });
    } catch (e) {
      if (e instanceof OutOfTime) throw e;
      out.push({ source, ok: false, note: errorText(e) });
    }
  }
  return out;
}

// ---- from forecast to probability ----

export interface Estimate {
  p: number;
  method: "track record" | "percentiles" | "published error";
  /** The middle of the reasons text: what the forecast said and how it became a probability. */
  why: string;
  extra: Record<string, unknown>;
}

const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const QUARTER_NAMES = ["first", "second", "third", "fourth"];

export function periodLabel(period: string): string {
  const q = /^(\d{4})Q([1-4])$/.exec(period);
  if (q) return `the ${QUARTER_NAMES[Number(q[2]) - 1]} quarter of ${q[1]}`;
  const m = /^(\d{4})-(\d{2})$/.exec(period);
  return m ? `${MONTH_NAMES[Number(m[2]) - 1]} ${m[1]}` : period;
}

function dayLabel(day: string): string {
  const [y, m, d] = day.split("-").map(Number);
  return `${MONTH_NAMES[(m ?? 1) - 1]} ${d}, ${y}`;
}

const days = (n: number) => `${n} day${n === 1 ? "" : "s"}`;

/** Our probability for one market from the forecast as stored, or the reason there is none. */
export interface EstimateAux {
  /** GDP: GDPNow's own misses by days before the advance estimate, as logged. */
  gdpHistory?: ForecastRow | null;
  /** GDP: the NY Fed Staff Nowcast for the same quarter, as logged. */
  nyfed?: ForecastRow | null;
}

export function estimate(terms: MarketTerms, f: ForecastRow, daysToRelease: number, aux: EstimateAux = {}): Estimate | { skip: string } {
  const spec = INDICATORS[terms.indicator];
  const when = `${days(daysToRelease)} before the figure is due on ${dayLabel(terms.releaseDay)}`;
  const base = { forecastId: f.id, forecastValue: f.value, forecastFirstSeenAt: f.firstSeenAt.toISOString() };
  if (f.value === null) return { skip: "the forecast has no value" };

  if (spec.source === "clevelandfed.nowcast") {
    const errors = Array.isArray(f.detail.errors) ? (f.detail.errors as number[]) : null;
    if (f.detail.daysToRelease !== daysToRelease) return { skip: "waiting for today's read of the nowcast" };
    if (!errors || errors.length < DATA_RULES.minHistory) return { skip: "the nowcast's track record is too short to use" };
    const r = probFromTrackRecord(f.value, errors, terms.range);
    return {
      p: r.p,
      method: "track record",
      why:
        `The Cleveland Fed's inflation nowcast put the ${spec.name} for ${periodLabel(terms.period)} at about ${f.value.toFixed(2)}%, ${when}. ` +
        `Going by how far off that nowcast was at the same distance from each of the last ${r.n} releases, the published figure would be ${terms.needs} ` +
        `in ${r.hits} of ${r.n} cases, which makes YES about ${pct(r.p)} likely.`,
      extra: { ...base, hits: r.hits, pastReleases: r.n },
    };
  }

  if (spec.source === "chicagofed.cflmi") {
    const qs = f.detail.quantiles as Record<number, number> | undefined;
    if (!qs) return { skip: "the forecast has no percentiles" };
    const p = probFromPercentiles(qs, terms.range);
    return {
      p,
      method: "percentiles",
      why:
        `The Chicago Fed's ${String(f.detail.release)} forecast put the unemployment rate for ${periodLabel(terms.period)} at about ${f.value.toFixed(2)}%, ` +
        `with about one chance in six of ${qs[16]}% or lower and one in six of ${qs[84]}% or higher, ${when}. ` +
        `Read as a bell curve through the percentiles it publishes, that makes a published rate of ${terms.needs} about ${pct(p)} likely.`,
      extra: { ...base, release: f.detail.release, quantiles: qs },
    };
  }

  // GDP: GDPNow's own track record at the same distance before the advance estimate.
  const byDays = aux.gdpHistory?.detail.byDays as Record<string, number[]> | undefined;
  const errors = byDays?.[String(daysToRelease)];
  if (!errors || errors.length < DATA_RULES.gdpMinQuarters) return { skip: "GDPNow's own track record at this distance is too short to use" };
  const ny = aux.nyfed?.value ?? null;
  if (ny !== null && Math.abs(ny - f.value) > DATA_RULES.gdpNowcastsMaxGap) {
    return { skip: `GDPNow and the NY Fed Staff Nowcast differ by more than ${DATA_RULES.gdpNowcastsMaxGap} point` };
  }
  const r = probFromTrackRecord(f.value, errors, terms.range);
  return {
    p: r.p,
    method: "track record",
    why:
      `The Atlanta Fed's GDPNow estimate for growth in ${periodLabel(terms.period)} was ${f.value.toFixed(1)}% (annual rate) as of its ${String(f.detail.asOfText)} update, ${when}. ` +
      (ny !== null
        ? `The New York Fed Staff Nowcast for the same quarter was ${ny.toFixed(2)}% (as of ${String(aux.nyfed!.detail.asOf)}), close enough to agree. `
        : "There was no New York Fed Staff Nowcast for this quarter on file to cross-check. ") +
      `Going by how far off GDPNow was at the same distance from each of the last ${r.n} advance estimates, the first official figure would be ${terms.needs} ` +
      `in ${r.hits} of ${r.n} cases, which makes YES about ${pct(r.p)} likely.`,
    extra: { ...base, hits: r.hits, pastQuarters: r.n, nyfedValue: ny, nyfedForecastId: aux.nyfed?.id ?? null, historyForecastId: aux.gdpHistory?.id ?? null },
  };
}

const cents = (p: number | null | undefined) => (p === null || p === undefined ? "no price" : `${Math.round(p * 100)} cents`);

export function reasonsText(terms: MarketTerms, est: Estimate, snap: Snapshot, c: SideChoice): string {
  const mid = snap.yesBid !== null && snap.yesAsk !== null ? (snap.yesBid + snap.yesAsk) / 2 : null;
  return [
    `This market pays YES if the published ${INDICATORS[terms.indicator].name} for ${periodLabel(terms.period)} is ${terms.needs}.`,
    est.why,
    `The market's price for YES was about ${cents(mid)} (bid ${cents(snap.yesBid)}, ask ${cents(snap.yesAsk)}).`,
    `Buying ${c.side.toUpperCase()} at about ${cents(c.fill.avgPrice)} a contract costs less than our estimate once the fee is counted, ` +
      `leaving about ${((c.edge ?? 0) * 100).toFixed(1)} cents a contract on ${c.fill.contracts} contracts.`,
    "The forecast is a public estimate, not the figure itself, and it can be wrong.",
  ].join(" ");
}

const SOURCE_TITLE: Record<SourceName, { name: string; url: string }> = {
  "clevelandfed.nowcast": { name: "Cleveland Fed Inflation Nowcasting", url: CLEVELAND_PAGE },
  "chicagofed.cflmi": { name: "Chicago Fed Labor Market Indicators", url: CFLMI_PAGE },
  "atlantafed.gdpnow": { name: "Atlanta Fed GDPNow", url: GDPNOW_PAGE },
  "atlantafed.gdpnow.history": { name: "Atlanta Fed GDPNow track record", url: GDPNOW_PAGE },
  "nyfed.nowcast": { name: "New York Fed Staff Nowcast", url: NYFED_PAGE },
  "atlantafed.mpt": { name: "Atlanta Fed Market Probability Tracker", url: MPT_PAGE },
  "fred.releases": { name: "FRED, St. Louis Fed", url: "https://fred.stlouisfed.org/" },
  "alfred.inflation": { name: "ALFRED first releases, St. Louis Fed", url: "https://alfred.stlouisfed.org/" },
};

export interface ScanOutcome {
  markets: number;
  skippedTerms: Record<string, number>;
  estimated: number;
  looked: number;
  calls: number;
  repeats: number;
  noCall: Record<string, number>;
  errors: string[];
}

export const CALLS_STOPPED: Record<Family, string> = {
  inflation: "inflation calls are stopped until a replay shows them beating the market",
  jobs: "jobs calls are stopped until a replay shows them beating the market",
  gdp: "GDP calls are stopped",
};

/** Look at every market the desk reads and make the calls the rules allow. */
export async function scanData(
  markets: DataMarket[],
  sourceOkAt: Partial<Record<SourceName, number | undefined>>,
  opts: GetOptions,
  hasTime: () => boolean,
  /** The clock. Calls are stamped with it, so nothing can be dated before what it was made on. */
  clock: () => Date = () => new Date(),
  makeCalls: Record<Family, boolean> = DATA_RULES.makeCalls,
): Promise<ScanOutcome> {
  const now = clock();
  const out: ScanOutcome = { markets: markets.length, skippedTerms: {}, estimated: 0, looked: 0, calls: 0, repeats: 0, noCall: {}, errors: [] };
  const note = (why: string) => {
    out.noCall[why] = (out.noCall[why] ?? 0) + 1;
  };
  const today = etDay(now);
  const candidates: { m: DataMarket; terms: MarketTerms; est: Estimate; f: ForecastRow; d: number }[] = [];
  const forecasts = new Map<string, ForecastRow | null>();

  for (const m of markets) {
    if (!m.terms) {
      const why = m.skip ?? "terms not read";
      out.skippedTerms[why] = (out.skippedTerms[why] ?? 0) + 1;
      continue;
    }
    const terms = m.terms;
    const spec = INDICATORS[terms.indicator as Indicator];
    const d = daysBetween(today, terms.releaseDay);
    if (d <= 0) {
      note("the figure is due today or is already out");
      continue;
    }
    if (d > DATA_RULES.maxDaysBeforeRelease[spec.family]) {
      note("too far ahead of the release");
      continue;
    }
    const okAt = sourceOkAt[spec.source];
    if (!okAt || now.getTime() - okAt > DATA_RULES.sourceMaxSilenceHours * 3600_000) {
      note("the forecast source has not been read lately");
      continue;
    }
    const fk = `${spec.source}|${terms.subject}`;
    if (!forecasts.has(fk)) forecasts.set(fk, await latestForecast(spec.source, terms.subject, now));
    const f = forecasts.get(fk);
    if (!f) {
      note("no forecast for this period yet");
      continue;
    }
    let aux: EstimateAux = {};
    if (spec.family === "gdp") {
      const hk = "atlantafed.gdpnow.history|us.gdp.saar:errors";
      if (!forecasts.has(hk)) forecasts.set(hk, await latestForecast("atlantafed.gdpnow.history", "us.gdp.saar:errors", now));
      const nk = `nyfed.nowcast|${terms.subject}`;
      if (!forecasts.has(nk)) forecasts.set(nk, await latestForecast("nyfed.nowcast", terms.subject, now));
      aux = { gdpHistory: forecasts.get(hk) ?? null, nyfed: forecasts.get(nk) ?? null };
    }
    const est = estimate(terms, f, d, aux);
    if ("skip" in est) {
      note(est.skip);
      continue;
    }
    out.estimated += 1;
    if (!makeCalls[spec.family]) {
      note(CALLS_STOPPED[spec.family]);
      continue;
    }
    candidates.push({ m, terms, est, f, d });
  }

  const res = await callCandidates(
    candidates.map((c) => {
      const spec = INDICATORS[c.terms.indicator];
      const src = SOURCE_TITLE[spec.source];
      return {
        target: c.m.market,
        desk: FAMILY_DESK[spec.family],
        p: c.est.p,
        call: (snap: Snapshot, choice: SideChoice) => ({
          desk: FAMILY_DESK[spec.family],
          ourProbYes: round4(c.est.p),
          reasons: reasonsText(c.terms, c.est, snap, choice),
          sources: [{ title: `${src.name}: ${spec.name}, ${periodLabel(c.terms.period)}`, url: src.url, firstSeenAt: c.f.firstSeenAt.toISOString() }],
          extra: {
            indicator: c.terms.indicator, subject: c.terms.subject, range: c.terms.range, needs: c.terms.needs,
            releaseDay: c.terms.releaseDay, daysToRelease: c.d, method: c.est.method, ...c.est.extra,
            minEdge: DATA_RULES.minEdgePerContract, referenceStake: DATA_RULES.referenceStake,
          },
        }),
      };
    }),
    {
      minEdge: DATA_RULES.minEdgePerContract, stake: DATA_RULES.referenceStake,
      callAgainWhenEstimateMovesBy: DATA_RULES.callAgainWhenEstimateMovesBy, repeatEveryMinutes: DATA_RULES.repeatEveryMinutes,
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
