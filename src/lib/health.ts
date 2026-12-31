import { q } from "@/lib/db";

// Every reader and job reports here. A failure is never silent: it sets the
// source to "failing" with the error, and writes an append-only event.
// Every fallback path calls logFallback with the reason it was taken.

export type HealthStatus = "ok" | "failing" | "unknown";

export interface HealthRow {
  source: string;
  status: HealthStatus;
  last_run_at: Date | null;
  last_ok_at: Date | null;
  last_error: string | null;
  last_error_at: Date | null;
  detail: Record<string, unknown> | null;
}

/** Plain-language names for the Source Health panel. */
export const SOURCE_LABELS: Record<string, string> = {
  "kalshi.catalogue": "Kalshi market list",
  "kalshi.series": "Kalshi series details (categories, fees)",
  "kalshi.snapshots": "Kalshi prices (hourly, all markets)",
  "kalshi.books": "Kalshi order books (watched markets)",
  "kalshi.resolutions": "Kalshi results",
  "polyus.catalogue": "Polymarket US market list",
  "polyus.snapshots": "Polymarket US prices (hourly, all markets)",
  "polyus.books": "Polymarket US order books (watched markets)",
  "polyus.resolutions": "Polymarket US results",
  "job.watchlist": "Watch list picker",
  "gap.matching": "Cross-venue matching (AI check of candidate pairs)",
  "gap.scan": "Cross-venue gap scan (confirmed pairs)",
  "data.clevelandfed": "Cleveland Fed inflation nowcast",
  "data.chicagofed": "Chicago Fed unemployment forecast",
  "data.gdpnow": "Atlanta Fed GDPNow estimate",
  "data.desk": "Data and forecasts desk (calls from public forecasts)",
  "data.nws": "National Weather Service forecasts and daily climate reports",
  "data.weather": "Weather part of the data desk (temperature markets)",
  "base.desks": "Baselines (always the market, long-shot fade, random pick)",
  "news.feeds": "News feeds (headlines, logged when first seen)",
  "news.desk": "News reaction desk (AI reading of fresh headlines)",
  "odds.log": "AI odds log (the AI's own odds beside the market's price; no calls)",
  "sentiment.log": "Online sentiment readings (logged only, no calls yet)",
  "probe.hosts": "Which sources answer from Vercel (checked once a day)",
  "data.nyfed": "New York Fed Staff Nowcast (GDP cross-check)",
  "data.mpt": "Atlanta Fed Market Probability Tracker (Fed rates, logged only)",
  "data.fred": "FRED released figures (needs FRED_API_KEY)",
  "fees.kalshi": "Kalshi fee model against the fees on your real fills (daily)",
  "attention.wikipedia": "Wikipedia pageviews for politics and culture subjects (daily, logged only)",
  "data.official": "Official data: NY Fed rates, Treasury yields, mortgage rates, global temperature, earthquakes, hurricanes",
  "options.deribit": "Deribit options-implied odds for bitcoin and ether markets (logged only)",
  "crowds.consensus": "Other forecasters (PredictIt, Manifold) matched to watched markets (logged only)",
  "crowds.polyintl": "International Polymarket prices matched to watched markets (logged only; not tradable from the US)",
  "fees.polyus": "Polymarket US fee model against real fills (not checkable: no fee on trade records)",
  "keyed.bea": "BEA: GDP as published (needs BEA_API_KEY)",
  "keyed.census": "Census: advance monthly retail sales (needs CENSUS_API_KEY)",
  "keyed.eia": "EIA weekly gasoline price and daily WTI oil price, read through FRED (needs FRED_API_KEY)",
  "keyed.noaa": "NOAA daily station highs and lows, checked against the Weather Service reports (needs NOAA_CDO_TOKEN)",
  "keyed.metaculus": "Metaculus community forecasts matched to watched markets (needs METACULUS_API_TOKEN)",
  "keyed.congress": "Congress.gov: bills with new actions (needs DATA_GOV_API_KEY)",
  "keyed.courtlistener": "CourtListener: new Supreme Court opinions (needs COURTLISTENER_API_TOKEN)",
  "keyed.youtube": "YouTube view counts for videos named in market rules (needs YOUTUBE_API_KEY)",
  "keyed.odds": "Sportsbook odds, paper study only (needs ODDS_API_KEY)",
  ai: "AI model calls",
};

export function errorText(e: unknown): string {
  if (e instanceof Error) return e.message.slice(0, 1000);
  return String(e).slice(0, 1000);
}

export async function reportOk(source: string, detail?: Record<string, unknown>): Promise<void> {
  await q(
    `INSERT INTO source_health (source, status, last_run_at, last_ok_at, detail)
     VALUES ($1, 'ok', now(), now(), $2)
     ON CONFLICT (source) DO UPDATE SET status = 'ok', last_run_at = now(), last_ok_at = now(), detail = EXCLUDED.detail`,
    [source, detail ? JSON.stringify(detail) : null],
  );
}

export async function reportFailure(source: string, err: unknown, detail?: Record<string, unknown>): Promise<void> {
  const msg = errorText(err);
  await q(
    `INSERT INTO source_health (source, status, last_run_at, last_error, last_error_at, detail)
     VALUES ($1, 'failing', now(), $2, now(), $3)
     ON CONFLICT (source) DO UPDATE SET status = 'failing', last_run_at = now(),
       last_error = EXCLUDED.last_error, last_error_at = now(), detail = EXCLUDED.detail`,
    [source, msg, detail ? JSON.stringify(detail) : null],
  );
  await q("INSERT INTO source_events (source, kind, message, detail) VALUES ($1, 'error', $2, $3)", [
    source,
    msg,
    detail ? JSON.stringify(detail) : null,
  ]);
}

/** Record that a fallback path was taken, and why. Required on every fallback. */
export async function logFallback(source: string, reason: string, detail?: Record<string, unknown>): Promise<void> {
  await q("INSERT INTO source_events (source, kind, message, detail) VALUES ($1, 'fallback', $2, $3)", [
    source,
    reason,
    detail ? JSON.stringify(detail) : null,
  ]);
}

export async function logInfo(source: string, message: string, detail?: Record<string, unknown>): Promise<void> {
  await q("INSERT INTO source_events (source, kind, message, detail) VALUES ($1, 'info', $2, $3)", [
    source,
    message,
    detail ? JSON.stringify(detail) : null,
  ]);
}

/** Sources expected to report, with the longest acceptable silence (minutes). */
export const EXPECTED_SOURCES: Record<string, number> = {
  "kalshi.catalogue": 180,
  "kalshi.snapshots": 130,
  "kalshi.books": 30,
  "kalshi.resolutions": 180,
  "polyus.catalogue": 180,
  "polyus.snapshots": 130,
  "polyus.books": 30,
  "polyus.resolutions": 180,
  "job.watchlist": 180,
  "gap.matching": 45,
  "gap.scan": 30,
  "data.clevelandfed": 180,
  "data.chicagofed": 120,
  "data.gdpnow": 120,
  "data.desk": 45,
  "data.nws": 45,
  "data.weather": 45,
  "base.desks": 90,
  "news.feeds": 30,
  "news.desk": 30,
  "odds.log": 130,
  "sentiment.log": 60,
  "probe.hosts": 26 * 60,
  "data.nyfed": 12 * 60,
  "data.mpt": 24 * 60,
  "data.fred": 12 * 60,
  "fees.kalshi": 26 * 60,
  "attention.wikipedia": 26 * 60,
  "data.official": 8 * 60,
  "options.deribit": 3 * 60,
  "crowds.consensus": 8 * 60,
  "crowds.polyintl": 3 * 60,
  "fees.polyus": 26 * 60,
  "keyed.bea": 8 * 60,
  "keyed.census": 8 * 60,
  "keyed.eia": 8 * 60,
  "keyed.noaa": 8 * 60,
  "keyed.metaculus": 8 * 60,
  "keyed.congress": 8 * 60,
  "keyed.courtlistener": 14 * 60,
  "keyed.youtube": 8 * 60,
  "keyed.odds": 26 * 60,
};

export interface HealthView extends HealthRow {
  label: string;
  stale: boolean;
  down: boolean;
}

export async function healthView(now: Date = new Date()): Promise<HealthView[]> {
  const rows = await q<HealthRow>("SELECT * FROM source_health ORDER BY source");
  const bySource = new Map(rows.map((r) => [r.source, r]));
  const all = new Set([...Object.keys(EXPECTED_SOURCES), ...bySource.keys()]);
  return [...all].sort().map((source) => {
    const r: HealthRow = bySource.get(source) ?? {
      source,
      status: "unknown",
      last_run_at: null,
      last_ok_at: null,
      last_error: null,
      last_error_at: null,
      detail: null,
    };
    const maxMin = EXPECTED_SOURCES[source];
    const stale =
      maxMin !== undefined &&
      (!r.last_run_at || now.getTime() - new Date(r.last_run_at).getTime() > maxMin * 60_000);
    return { ...r, label: SOURCE_LABELS[source] ?? source, stale, down: r.status === "failing" || stale };
  });
}

export async function recentEvents(limit = 50): Promise<
  { source: string; at: Date; kind: string; message: string }[]
> {
  return q("SELECT source, at, kind, message FROM source_events ORDER BY at DESC LIMIT $1", [limit]);
}
