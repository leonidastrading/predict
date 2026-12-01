// Kalshi public market data, read-only.
// Docs checked 2026-12-01: https://docs.kalshi.com
//   Base URL (recommended):       https://external-api.kalshi.com/trade-api/v2
//   GET /events?status=open&with_nested_markets=true&limit<=200&cursor=   (catalogue + list prices)
//   GET /series/{series_ticker}                                           (category, fee_type, fee_multiplier)
//   GET /markets/orderbooks?tickers=..(<=100)                             (bids only; asks implied)
//   GET /markets?status=settled&min_settled_ts=                           (results)
//   GET /events/fee_changes                                               (event-level fee overrides)
// Prices are dollar strings ("0.4200"), counts fixed-point strings ("13.00").
// Orderbook arrays are ascending; the best bid is the LAST element.
// A YES bid at X is a NO ask at 1-X, and a NO bid at Y is a YES ask at 1-Y.

import { getJson, type GetOptions } from "@/lib/http";
import { num, r4 } from "@/lib/num";
import {
  DEPTH_LEVELS,
  type CatalogueRecord,
  type FeeSchedule,
  type Level,
  type ResolutionRecord,
  type Snapshot,
} from "@/venues/types";

export const KALSHI_BASE = "https://external-api.kalshi.com/trade-api/v2";

export interface KalshiMarket {
  ticker: string;
  event_ticker: string;
  title: string;
  yes_sub_title?: string;
  no_sub_title?: string;
  market_type?: string;
  status: string;
  open_time?: string;
  close_time?: string;
  expected_expiration_time?: string;
  latest_expiration_time?: string;
  rules_primary?: string;
  rules_secondary?: string;
  yes_bid_dollars?: string;
  yes_ask_dollars?: string;
  no_bid_dollars?: string;
  no_ask_dollars?: string;
  yes_bid_size_fp?: string;
  yes_ask_size_fp?: string;
  last_price_dollars?: string;
  volume_fp?: string;
  volume_24h_fp?: string;
  open_interest_fp?: string;
  result?: string;
  settlement_value_dollars?: string | null;
  settlement_ts?: string | null;
  can_close_early?: boolean;
  early_close_condition?: string;
  price_level_structure?: string;
  [k: string]: unknown;
}

export interface KalshiEvent {
  event_ticker: string;
  series_ticker: string;
  title: string;
  sub_title?: string;
  category?: string;
  mutually_exclusive?: boolean;
  settlement_sources?: { name: string; url: string }[];
  markets?: KalshiMarket[];
  [k: string]: unknown;
}

export interface KalshiSeries {
  ticker: string;
  title: string;
  category?: string;
  fee_type?: string;
  fee_multiplier?: number;
  settlement_sources?: { name: string; url: string }[];
  contract_terms_url?: string;
  contract_url?: string;
  [k: string]: unknown;
}

// Price fields change every read; they are snapshots, not catalogue.
const VOLATILE_MARKET_FIELDS = new Set([
  "yes_bid_dollars",
  "yes_ask_dollars",
  "no_bid_dollars",
  "no_ask_dollars",
  "yes_bid_size_fp",
  "yes_ask_size_fp",
  "last_price_dollars",
  "previous_price_dollars",
  "previous_yes_bid_dollars",
  "previous_yes_ask_dollars",
  "volume_fp",
  "volume_24h_fp",
  "open_interest_fp",
  "liquidity_dollars",
  "updated_time",
  "last_updated_ts",
]);

export function stripVolatile(m: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(m)) if (!VOLATILE_MARKET_FIELDS.has(k)) out[k] = v;
  return out;
}

// Catalogue fields with no column of their own, kept so nothing the venue
// published about the contract is lost. Everything else is in columns.
const KALSHI_EXTRA_MARKET = [
  "market_type", "yes_sub_title", "no_sub_title", "strike_type", "floor_strike", "cap_strike", "custom_strike",
  "can_close_early", "early_close_condition", "settlement_timer_seconds", "price_level_structure", "price_ranges",
  "notional_value_dollars", "settlement_bounds_type", "settlement_floor_dollars", "fee_waiver_expiration_time",
  "occurrence_datetime", "expiration_value", "result", "settlement_value_dollars", "settlement_ts",
];

export function kalshiExtra(ev: KalshiEvent, m: KalshiMarket): Record<string, unknown> {
  const market: Record<string, unknown> = {};
  for (const k of KALSHI_EXTRA_MARKET) if (m[k] !== undefined && m[k] !== "" && m[k] !== null) market[k] = m[k];
  return {
    market,
    event: { title: ev.title, sub_title: ev.sub_title, mutually_exclusive: ev.mutually_exclusive, strike_period: ev.strike_period },
  };
}

export function kalshiFeeSchedule(series: KalshiSeries | null): FeeSchedule {
  if (!series || !series.fee_type) {
    return { model: "pending", venueFeeType: null, coefficient: null, multiplier: null, source: "series not read yet" };
  }
  const t = series.fee_type;
  const model: FeeSchedule["model"] = t.startsWith("quadratic") ? "quadratic" : t === "flat" ? "flat" : "unknown";
  return {
    model,
    venueFeeType: t,
    coefficient: null, // the base rate is a rule, not venue data: see src/rules/fees.ts
    multiplier: typeof series.fee_multiplier === "number" ? series.fee_multiplier : null,
    source: `GET /series/${series.ticker}`,
  };
}

export function parseKalshiCatalogue(
  ev: KalshiEvent,
  m: KalshiMarket,
  series: KalshiSeries | null,
): CatalogueRecord {
  const sub = m.yes_sub_title && m.yes_sub_title !== m.title ? m.yes_sub_title : null;
  return {
    venue: "kalshi",
    marketId: m.ticker,
    eventId: ev.event_ticker,
    seriesId: ev.series_ticker,
    title: m.title || ev.title,
    subtitle: sub ?? ev.sub_title ?? ev.title ?? null,
    rulesPrimary: m.rules_primary ?? null,
    rulesSecondary: m.rules_secondary?.trim() ? m.rules_secondary : null,
    settlementSources: (ev.settlement_sources ?? series?.settlement_sources ?? null)?.map((s) => ({
      name: s.name,
      url: s.url ?? null,
    })) ?? null,
    contractTermsUrl: series?.contract_terms_url ?? null,
    venueCategory: ev.category ?? series?.category ?? null,
    openTime: m.open_time ?? null,
    closeTime: m.close_time ?? null,
    expectedResolveTime: m.expected_expiration_time ?? null,
    latestResolveTime: m.latest_expiration_time ?? null,
    status: m.status ?? null,
    feeSchedule: kalshiFeeSchedule(series),
    url: null, // web link format not verified (kalshi.com blocks automated reads); shown as ticker
    raw: kalshiExtra(ev, m),
  };
}

/** Kalshi shows 0 for "no bid" and 1 for "no ask"; both mean nothing resting. */
function bidOrNull(px: unknown, size?: unknown): number | null {
  const p = num(px);
  if (p === null || p <= 0) return null;
  if (size !== undefined && num(size) === 0) return null;
  return p;
}
function askOrNull(px: unknown, size?: unknown): number | null {
  const p = num(px);
  if (p === null || p >= 1 || p <= 0) return null;
  if (size !== undefined && num(size) === 0) return null;
  return p;
}

/** Top-of-book snapshot from the market list (used hourly for every market). */
export function kalshiListSnapshot(m: KalshiMarket, readAt: Date): Snapshot {
  return {
    venue: "kalshi",
    marketId: m.ticker,
    readAt,
    source: "list",
    yesBid: bidOrNull(m.yes_bid_dollars, m.yes_bid_size_fp),
    yesAsk: askOrNull(m.yes_ask_dollars, m.yes_ask_size_fp),
    noBid: bidOrNull(m.no_bid_dollars),
    noAsk: askOrNull(m.no_ask_dollars),
    lastPrice: num(m.last_price_dollars) || null,
    yesBidSize: num(m.yes_bid_size_fp),
    yesAskSize: num(m.yes_ask_size_fp),
    yesBids: null,
    yesAsks: null,
    volume: num(m.volume_fp),
    volume24h: num(m.volume_24h_fp),
    openInterest: num(m.open_interest_fp),
    status: m.status ?? null,
  };
}

export interface KalshiBook {
  yes_dollars: [string, string][];
  no_dollars: [string, string][];
}

/** Full-depth snapshot from the order book (used for watched markets). */
export function kalshiBookSnapshot(
  ticker: string,
  book: KalshiBook,
  readAt: Date,
  listInfo?: Pick<Snapshot, "lastPrice" | "volume" | "volume24h" | "openInterest" | "status">,
): Snapshot {
  const levels = (arr: [string, string][] | undefined): Level[] =>
    (arr ?? [])
      .map(([p, qn]) => [num(p), num(qn)] as [number | null, number | null])
      .filter((l): l is Level => l[0] !== null && l[1] !== null && l[1] > 0);
  // Ascending from the venue; best bid is last.
  const yesBidsAsc = levels(book.yes_dollars);
  const noBidsAsc = levels(book.no_dollars);
  const yesBids = [...yesBidsAsc].reverse().slice(0, DEPTH_LEVELS);
  // A NO bid at Y is a YES ask at 1-Y; best YES ask comes from the best NO bid.
  const yesAsks: Level[] = [...noBidsAsc]
    .reverse()
    .slice(0, DEPTH_LEVELS)
    .map(([p, qn]) => [r4(1 - p), qn]);
  const bestYesBid = yesBids[0]?.[0] ?? null;
  const bestNoBid = noBidsAsc.length ? noBidsAsc[noBidsAsc.length - 1]![0] : null;
  return {
    venue: "kalshi",
    marketId: ticker,
    readAt,
    source: "book",
    yesBid: bestYesBid,
    yesAsk: yesAsks[0]?.[0] ?? null,
    noBid: bestNoBid,
    noAsk: bestYesBid === null ? null : r4(1 - bestYesBid),
    lastPrice: listInfo?.lastPrice ?? null,
    yesBidSize: yesBids[0]?.[1] ?? null,
    yesAskSize: yesAsks[0]?.[1] ?? null,
    yesBids,
    yesAsks,
    volume: listInfo?.volume ?? null,
    volume24h: listInfo?.volume24h ?? null,
    openInterest: listInfo?.openInterest ?? null,
    status: listInfo?.status ?? null,
  };
}

export function parseKalshiResolution(m: KalshiMarket): ResolutionRecord | null {
  const status = m.status;
  let outcome: ResolutionRecord["outcome"] | null = null;
  if (status === "disputed") outcome = "disputed";
  else if (m.result === "yes" || m.result === "no" || m.result === "scalar") outcome = m.result;
  if (!outcome) return null;
  return {
    venue: "kalshi",
    marketId: m.ticker,
    outcome,
    settlementValue: num(m.settlement_value_dollars),
    resolvedAt: m.settlement_ts ?? null,
    source: "Kalshi API GET /markets (result, settlement_value_dollars, settlement_ts)",
    venueStatus: status,
    raw: stripVolatile(m),
  };
}

// ---- network ----

export async function fetchKalshiEventsPage(cursor: string | null, opts: GetOptions) {
  const u = new URL(`${KALSHI_BASE}/events`);
  u.searchParams.set("status", "open");
  u.searchParams.set("with_nested_markets", "true");
  u.searchParams.set("limit", "200");
  if (cursor) u.searchParams.set("cursor", cursor);
  return getJson<{ cursor?: string; events: KalshiEvent[] }>(u.toString(), opts);
}

export async function fetchKalshiSeries(ticker: string, opts: GetOptions) {
  const d = await getJson<{ series: KalshiSeries }>(`${KALSHI_BASE}/series/${encodeURIComponent(ticker)}`, opts);
  return d.series;
}

export async function fetchKalshiOrderbooks(tickers: string[], opts: GetOptions) {
  if (tickers.length === 0 || tickers.length > 100) throw new Error("1 to 100 tickers per orderbook request");
  const u = new URL(`${KALSHI_BASE}/markets/orderbooks`);
  for (const t of tickers) u.searchParams.append("tickers", t);
  return getJson<{ orderbooks: { ticker: string; orderbook_fp: KalshiBook }[] }>(u.toString(), opts);
}

export async function fetchKalshiSettled(minSettledTs: number, cursor: string | null, opts: GetOptions) {
  const u = new URL(`${KALSHI_BASE}/markets`);
  u.searchParams.set("status", "settled");
  u.searchParams.set("min_settled_ts", String(minSettledTs));
  u.searchParams.set("mve_filter", "exclude");
  u.searchParams.set("limit", "1000");
  if (cursor) u.searchParams.set("cursor", cursor);
  return getJson<{ cursor?: string; markets: KalshiMarket[] }>(u.toString(), opts);
}

export async function fetchKalshiMarkets(tickers: string[], opts: GetOptions) {
  const u = new URL(`${KALSHI_BASE}/markets`);
  u.searchParams.set("tickers", tickers.join(","));
  u.searchParams.set("limit", "1000");
  return getJson<{ cursor?: string; markets: KalshiMarket[] }>(u.toString(), opts);
}

export interface KalshiEventFeeChange {
  id: string;
  event_ticker: string;
  series_ticker?: string;
  fee_type_override: string | null;
  fee_multiplier_override: number | null;
  scheduled_ts: string;
}

/** GET /events/fee_changes: event-level fee overrides layered on the series fee (public). */
export async function fetchKalshiEventFeeChanges(cursor: string | null, opts: GetOptions) {
  const u = new URL(`${KALSHI_BASE}/events/fee_changes`);
  u.searchParams.set("limit", "1000");
  if (cursor) u.searchParams.set("cursor", cursor);
  return getJson<{ cursor?: string; event_fee_changes: KalshiEventFeeChange[] }>(u.toString(), opts);
}
