import { getJson, type GetOptions } from "@/lib/http";
import type { FeedItem } from "@/sources/rss";

// Keyed and public APIs added on 2026-12-01, each checked against its own docs
// that day. Keys come only from Vercel environment variables; none is logged.
// All requests are GETs through lib/http.ts.

type Env = Record<string, string | undefined>;

// ---------- Alpaca market data: news (docs.alpaca.markets/reference/news-3) ----------
// GET https://data.alpaca.markets/v1beta1/news, headers APCA-API-KEY-ID and
// APCA-API-SECRET-KEY; limit 1 to 50; newest first by default; fields news[].id,
// headline, summary, created_at, updated_at, url (may be null), symbols, source.

export const ALPACA_NEWS = "https://data.alpaca.markets/v1beta1/news";
export const ALPACA_KEYS = ["ALPACA_API_KEY_ID", "ALPACA_API_SECRET_KEY"] as const;

export const alpacaMissing = (env: Env = process.env) => ALPACA_KEYS.filter((k) => !env[k]?.trim());

interface AlpacaNews {
  news?: { id: number; headline: string; summary?: string; created_at?: string; url?: string | null; source?: string; symbols?: string[] }[];
}

export function parseAlpacaNews(j: AlpacaNews): FeedItem[] {
  return (j.news ?? []).map((n) => ({
    key: `alpaca:${n.id}`,
    title: n.headline,
    summary: n.summary ? n.summary.slice(0, 400) : null,
    url: n.url ?? null,
    publishedAt: n.created_at ? new Date(n.created_at) : null,
  }));
}

export async function fetchAlpacaNews(opts: GetOptions, env: Env = process.env): Promise<FeedItem[]> {
  const j = await getJson<AlpacaNews>(`${ALPACA_NEWS}?limit=50&sort=desc`, {
    ...opts,
    headers: { "APCA-API-KEY-ID": env.ALPACA_API_KEY_ID!.trim(), "APCA-API-SECRET-KEY": env.ALPACA_API_SECRET_KEY!.trim() },
  });
  return parseAlpacaNews(j);
}

// ---------- Bluesky AppView search (docs: app.bsky.feed.searchPosts lexicon) ----------
// Unauthenticated GET on the AppView. public.api.bsky.app refused both the build
// container and Vercel (HTTP 403) on 2026-12-01; api.bsky.app answered both.
// q required, sort "latest", limit 1 to 100. Response posts[].indexedAt,
// record.createdAt. Only counts are kept: no post text is stored.

export const BSKY_SEARCH = "https://api.bsky.app/xrpc/app.bsky.feed.searchPosts";
export const BSKY_TERMS = ["bitcoin", "ethereum", "solana"] as const;

export interface MentionRate {
  term: string;
  posts: number;
  /** Posts an hour over the span the newest posts cover. */
  perHour: number | null;
  newestAt: Date | null;
  oldestAt: Date | null;
}

export function parseBskyMentions(term: string, j: { posts?: { indexedAt?: string; record?: { createdAt?: string } }[] }): MentionRate {
  const times = (j.posts ?? [])
    .map((p) => Date.parse(p.indexedAt ?? p.record?.createdAt ?? ""))
    .filter((t) => Number.isFinite(t))
    .sort((a, b) => a - b);
  const span = times.length > 1 ? (times[times.length - 1]! - times[0]!) / 3_600_000 : 0;
  return {
    term,
    posts: times.length,
    perHour: span > 0 ? Math.round((times.length / span) * 10) / 10 : null,
    newestAt: times.length ? new Date(times[times.length - 1]!) : null,
    oldestAt: times.length ? new Date(times[0]!) : null,
  };
}

export async function fetchBskyMentions(term: string, opts: GetOptions): Promise<MentionRate> {
  const j = await getJson<{ posts?: { indexedAt?: string }[] }>(`${BSKY_SEARCH}?q=${encodeURIComponent(term)}&sort=latest&limit=100`, opts);
  return parseBskyMentions(term, j);
}

// ---------- FRED (fred.stlouisfed.org/docs/api/fred/series_observations.html) ----------
// GET https://api.stlouisfed.org/fred/series/observations with series_id,
// api_key, file_type=json; output_type 4 = "Observations, Initial Release
// Only"; values are strings, "." means missing. 120 requests a minute.
// realtime_start and realtime_end default to today, and on a day with no new
// release FRED answers 400 "No vintage dates exist for the specified real-time
// period" (seen live, 2026-12-01), so first releases are asked for over the
// whole real-time history.

export const FRED_OBS = "https://api.stlouisfed.org/fred/series/observations";
export const FRED_KEY = "FRED_API_KEY";

/** The released figures logged from FRED: first releases, as the markets settle on them. */
export const FRED_SERIES = [
  { id: "CPIAUCSL", what: "CPI, all items (index, seasonally adjusted)" },
  { id: "CPILFESL", what: "CPI less food and energy (index, seasonally adjusted)" },
  { id: "PCEPILFE", what: "PCE price index less food and energy" },
  { id: "UNRATE", what: "Unemployment rate" },
  { id: "PAYEMS", what: "Nonfarm payrolls (thousands)" },
  { id: "ADPMNUSNERSA", what: "ADP private payrolls (persons)" },
  { id: "A191RL1Q225SBEA", what: "Real GDP growth (annual rate)" },
  { id: "ICSA", what: "Initial jobless claims (weekly)" },
] as const;

export interface FredObs {
  date: string;
  value: number | null;
  realtimeStart: string;
}

export function parseFred(j: { observations?: { date: string; value: string; realtime_start: string }[] }): FredObs[] {
  return (j.observations ?? []).map((o) => ({
    date: o.date,
    value: o.value === "." ? null : Number(o.value),
    realtimeStart: o.realtime_start,
  }));
}

/** First releases of a series, newest first. The key goes in the query string, so this URL is never logged. */
export async function fetchFredFirstReleases(
  seriesId: string,
  opts: GetOptions,
  env: Env = process.env,
  limit = 24,
  /** FRED "units": lin (levels), pch (percent change from the period before), pc1 (from a year before). */
  units: "lin" | "pch" | "pc1" = "lin",
): Promise<FredObs[]> {
  const url = `${FRED_OBS}?series_id=${encodeURIComponent(seriesId)}&api_key=${encodeURIComponent(env[FRED_KEY]!.trim())}&file_type=json&output_type=4&realtime_start=1776-07-04&realtime_end=9999-12-31&units=${units}&sort_order=desc&limit=${limit}`;
  return parseFred(await getJson(url, opts));
}

/** The newest values of a series as published today, newest first. */
export async function fetchFredLatest(seriesId: string, opts: GetOptions, limit: number, env: Env = process.env): Promise<FredObs[]> {
  const url = `${FRED_OBS}?series_id=${encodeURIComponent(seriesId)}&api_key=${encodeURIComponent(env[FRED_KEY]!.trim())}&file_type=json&sort_order=desc&limit=${limit}`;
  return parseFred(await getJson(url, opts));
}

/**
 * A series as it stood on one vintage date (realtime_start = realtime_end =
 * that day), for observations from `from` to `to`. FRED refuses percent
 * changes with output_type 4 ("units must be 'lin'", seen live 2026-12-01),
 * so first-release changes are computed from the levels of the same vintage.
 */
export async function fetchFredAsOf(seriesId: string, vintage: string, from: string, to: string, opts: GetOptions, env: Env = process.env): Promise<FredObs[]> {
  const url =
    `${FRED_OBS}?series_id=${encodeURIComponent(seriesId)}&api_key=${encodeURIComponent(env[FRED_KEY]!.trim())}&file_type=json` +
    `&realtime_start=${vintage}&realtime_end=${vintage}&observation_start=${from}&observation_end=${to}`;
  return parseFred(await getJson(url, opts));
}

/** Percent changes from levels of one vintage: over the month and over twelve months. Null when a level is missing. */
export function changesFromVintage(obs: FredObs[], month: string): { pch: number | null; pc1: number | null } {
  const at = (d: string) => obs.find((o) => o.date === d)?.value ?? null;
  const [y, m] = month.split("-").map(Number) as [number, number];
  const prev = m === 1 ? `${y - 1}-12-01` : `${y}-${String(m - 1).padStart(2, "0")}-01`;
  const yearAgo = `${y - 1}-${String(m).padStart(2, "0")}-01`;
  const now = at(`${month}-01`);
  const p = at(prev);
  const ya = at(yearAgo);
  const r4 = (x: number) => Math.round(x * 1e4) / 1e4;
  return {
    pch: now !== null && p !== null && p !== 0 ? r4((now / p - 1) * 100) : null,
    pc1: now !== null && ya !== null && ya !== 0 ? r4((now / ya - 1) * 100) : null,
  };
}

/**
 * ALFRED first releases of the inflation figures the Cleveland Fed nowcasts,
 * as percent changes computed within each first-release vintage, so a
 * nowcast's misses are measured against what was first published, not
 * against later revisions.
 */
export const FIRST_RELEASE_SERIES = { cpi: "CPIAUCSL", corecpi: "CPILFESL", pce: "PCEPI", corepce: "PCEPILFE" } as const;
