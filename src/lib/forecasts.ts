import { q } from "@/lib/db";
import { contentHash } from "@/lib/hash";
import { num } from "@/lib/num";

// Public forecasts and published outcomes, as read. Both tables are
// append-only. A row is written only when the content changes, so
// first_seen_at is the moment this tool first knew that value: a call may only
// lean on a forecast first seen at or before the call.

export interface ForecastInput {
  /** Who published it, e.g. "clevelandfed.nowcast". */
  source: string;
  /** What is forecast, e.g. "us.cpi.mom:2026-11". Outcomes use the same names. */
  subject: string;
  /** The point forecast in the subject's own units, when there is one. */
  value: number | null;
  unit: string;
  /** Everything else the source said that the desk uses (quantiles, error history...). */
  detail: Record<string, unknown>;
  url: string | null;
  /** The source's own publication time, when it gives one. */
  sourceTime: Date | null;
}

export interface ForecastRow extends ForecastInput {
  id: number;
  firstSeenAt: Date;
}

interface DbRow {
  id: string;
  source: string;
  subject: string;
  value: string | null;
  unit: string;
  detail: Record<string, unknown>;
  url: string | null;
  source_time: Date | null;
  first_seen_at: Date;
  content_hash: string;
}

const toRow = (r: DbRow): ForecastRow => ({
  id: Number(r.id),
  source: r.source,
  subject: r.subject,
  value: num(r.value),
  unit: r.unit,
  detail: r.detail ?? {},
  url: r.url,
  sourceTime: r.source_time ? new Date(r.source_time) : null,
  firstSeenAt: new Date(r.first_seen_at),
});

const hashOf = (f: ForecastInput) =>
  contentHash({ value: f.value, unit: f.unit, detail: f.detail, sourceTime: f.sourceTime?.toISOString() ?? null });

async function saveInto(table: "forecasts" | "actuals", f: ForecastInput): Promise<{ row: ForecastRow; isNew: boolean }> {
  const hash = hashOf(f);
  const [last] = await q<DbRow>(
    `SELECT * FROM ${table} WHERE source = $1 AND subject = $2 ORDER BY id DESC LIMIT 1`,
    [f.source, f.subject],
  );
  if (last && last.content_hash === hash) return { row: toRow(last), isNew: false };
  const [ins] = await q<DbRow>(
    `INSERT INTO ${table} (source, subject, value, unit, detail, url, source_time, content_hash)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
    [f.source, f.subject, f.value, f.unit, JSON.stringify(f.detail), f.url, f.sourceTime, hash],
  );
  return { row: toRow(ins!), isNew: true };
}

/** Store a forecast if it differs from the last one stored for the same source and subject. */
export function saveForecast(f: ForecastInput) {
  return saveInto("forecasts", f);
}

/** Store a published outcome (same rule: only when it differs from the last one stored). */
export function saveActual(f: ForecastInput & { value: number }) {
  return saveInto("actuals", f);
}

/** The newest forecast for a subject that had been seen by `at` (default: now). */
export async function latestForecast(source: string, subject: string, at: Date = new Date()): Promise<ForecastRow | null> {
  const [r] = await q<DbRow>(
    `SELECT * FROM forecasts WHERE source = $1 AND subject = $2 AND first_seen_at <= $3 ORDER BY id DESC LIMIT 1`,
    [source, subject, at],
  );
  return r ? toRow(r) : null;
}

/**
 * The newest forecast of every subject first seen in the last `days`, for
 * display. Station weather forecasts (one subject per station and day, so
 * hundreds) are left out unless asked for; they are counted separately.
 */
export async function currentForecasts(limit = 200, opts: { days?: number; weather?: boolean; sources?: readonly string[] } = {}): Promise<ForecastRow[]> {
  const rows = await q<DbRow>(
    `SELECT * FROM (
       SELECT DISTINCT ON (source, subject) * FROM forecasts
       WHERE first_seen_at > now() - make_interval(days => $2::int) AND ($3::boolean OR source <> 'nws.grid')
         AND ($4::text[] IS NULL OR source = ANY($4::text[]))
       ORDER BY source, subject, id DESC
     ) x ORDER BY first_seen_at DESC LIMIT $1`,
    [limit, opts.days ?? 30, opts.weather ?? false, opts.sources ? [...opts.sources] : null],
  );
  return rows.map(toRow);
}

/** The published forecasts the desks make calls from; all are in percent. */
export const CALL_FORECAST_SOURCES = ["clevelandfed.nowcast", "chicagofed.cflmi", "atlantafed.gdpnow", "nyfed.nowcast"] as const;

export interface LoggedSourceLine {
  source: string;
  unit: string;
  items: number;
  lastNewAt: Date;
}

/** Everything else logged in the last `days` days (no calls come from it), one line per source. */
export async function loggedOnlySummary(days = 2): Promise<LoggedSourceLine[]> {
  const rows = await q<{ source: string; unit: string; items: string; last: Date }>(
    `SELECT source, (array_agg(unit ORDER BY id DESC))[1] AS unit, count(DISTINCT subject)::text AS items, max(first_seen_at) AS last
     FROM forecasts
     WHERE first_seen_at > now() - make_interval(days => $1::int) AND source <> 'nws.grid' AND NOT (source = ANY($2::text[]))
     GROUP BY source ORDER BY max(first_seen_at) DESC`,
    [days, [...CALL_FORECAST_SOURCES]],
  );
  return rows.map((r) => ({ source: r.source, unit: r.unit, items: Number(r.items), lastNewAt: r.last }));
}

/** How many station-and-day weather forecasts have been logged in the last two days. */
export async function weatherForecastCount(): Promise<number> {
  const [r] = await q<{ n: string }>(
    "SELECT count(DISTINCT subject)::text AS n FROM forecasts WHERE source = 'nws.grid' AND first_seen_at > now() - interval '2 days'",
  );
  return Number(r?.n ?? 0);
}
