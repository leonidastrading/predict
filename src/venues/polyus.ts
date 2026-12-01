// Polymarket US (the CFTC-regulated US exchange), public market data, read-only.
// Docs checked 2026-12-01: https://docs.polymarket.us
//   Public base: https://gateway.polymarket.us  (no key needed)
//   GET /v1/markets?active=true&closed=false&limit=&offset=   (catalogue + best bid/ask)
//   GET /v1/markets/{slug}/book                               (bids desc, offers asc, stats)
//   GET /v1/markets/{slug}/settlement                         ({slug, settlement})
// One instrument per market: the YES ("long") book. Buying NO is selling YES,
// so the NO ask is 1 - best YES bid and the NO bid is 1 - best YES ask.
// Fees: coefficient x contracts x price x (1 - price); the market's
// feeCoefficient field gives the coefficient that applies to it.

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

export const POLYUS_GATEWAY = "https://gateway.polymarket.us";

interface Amount {
  value: string;
  currency?: string;
}

export interface PolyUsMarket {
  id: string;
  slug: string;
  question?: string | null;
  title?: string | null;
  subtitle?: string | null;
  description?: string | null;
  category?: string | null;
  eventSubcategory?: string | null;
  startDate?: string | null;
  endDate?: string | null;
  active?: boolean | null;
  closed?: boolean | null;
  status?: string | null;
  feeCoefficient?: number | null;
  contractTermsUrl?: string | null;
  bestBidQuote?: Amount | null;
  bestAskQuote?: Amount | null;
  sportsMarketType?: string | null;
  [k: string]: unknown;
}

export interface PolyUsBook {
  marketData: {
    marketSlug: string;
    bids?: { px: Amount; qty: string }[];
    offers?: { px: Amount; qty: string }[];
    state?: string;
    stats?: {
      lastTradePx?: Amount;
      sharesTraded?: string;
      openInterest?: string;
      [k: string]: unknown;
    };
    transactTime?: string;
  };
}

const VOLATILE = new Set(["bestBidQuote", "bestAskQuote", "outcomePrices", "updatedAt", "ep3SyncedAt"]);

export function stripVolatilePoly(m: PolyUsMarket): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(m)) {
    if (VOLATILE.has(k)) continue;
    if (k === "marketSides" && Array.isArray(v)) {
      out[k] = v.map((s: Record<string, unknown>) => {
        const { price: _p, quote: _q, updatedAt: _u, team: _t, ...rest } = s;
        return rest;
      });
      continue;
    }
    out[k] = v;
  }
  return out;
}

export function polyFeeSchedule(m: PolyUsMarket): FeeSchedule {
  const c = typeof m.feeCoefficient === "number" ? m.feeCoefficient : null;
  return {
    model: c === null ? "unknown" : "quadratic",
    venueFeeType: c === null ? null : "theta x C x p x (1-p)",
    coefficient: c,
    multiplier: null,
    source: "GET /v1/markets feeCoefficient (docs.polymarket.us/fees)",
  };
}

export function parsePolyCatalogue(m: PolyUsMarket): CatalogueRecord {
  const question = m.question ?? null;
  const title = m.title ?? null;
  // Multi-outcome events put the event in `question` and the outcome in `title`.
  const fullTitle = question && title && title !== question ? `${question}: ${title}` : (question ?? title ?? m.slug);
  return {
    venue: "polyus",
    marketId: m.slug,
    eventId: null,
    seriesId: null,
    title: fullTitle,
    subtitle: m.subtitle ?? null,
    rulesPrimary: m.description ?? null,
    rulesSecondary: null,
    settlementSources: null, // not a structured field; named inside the rules text and contract terms
    contractTermsUrl: m.contractTermsUrl ?? null,
    venueCategory: m.category ?? null,
    openTime: m.startDate ?? null,
    closeTime: m.endDate ?? null,
    expectedResolveTime: m.endDate ?? null,
    latestResolveTime: null,
    status: m.status ?? null,
    feeSchedule: polyFeeSchedule(m),
    url: null, // web link format not verified; shown as slug
    raw: polyExtra(m),
  };
}

// Catalogue fields with no column of their own (see kalshiExtra).
const POLY_EXTRA = [
  "id", "question", "title", "eventSubcategory", "marketType", "sportsMarketType", "sportsMarketTypeV2", "line",
  "orderPriceMinTickSize", "minimumTradeQty", "assetPriceTerms", "gameId", "hidden", "comboEnabled",
];

export function polyExtra(m: PolyUsMarket): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of POLY_EXTRA) if (m[k] !== undefined && m[k] !== null && m[k] !== "") out[k] = m[k];
  const sides = (m as { marketSides?: Record<string, unknown>[] }).marketSides;
  if (Array.isArray(sides)) out.marketSides = sides.map((x) => ({ id: x.id, description: x.description, long: x.long, identifier: x.identifier }));
  const tags = (m as { tags?: unknown[] }).tags;
  if (Array.isArray(tags) && tags.length) out.tags = tags;
  return out;
}

export function polyListSnapshot(m: PolyUsMarket, readAt: Date): Snapshot {
  const yesBid = num(m.bestBidQuote?.value);
  const yesAsk = num(m.bestAskQuote?.value);
  return {
    venue: "polyus",
    marketId: m.slug,
    readAt,
    source: "list",
    yesBid: yesBid && yesBid > 0 ? yesBid : null,
    yesAsk: yesAsk && yesAsk > 0 && yesAsk < 1 ? yesAsk : null,
    noBid: yesAsk && yesAsk > 0 && yesAsk < 1 ? r4(1 - yesAsk) : null,
    noAsk: yesBid && yesBid > 0 ? r4(1 - yesBid) : null,
    lastPrice: null,
    yesBidSize: null,
    yesAskSize: null,
    yesBids: null,
    yesAsks: null,
    volume: null,
    volume24h: null,
    openInterest: null,
    status: m.status ?? null,
  };
}

export function polyBookSnapshot(slug: string, book: PolyUsBook, readAt: Date): Snapshot {
  const d = book.marketData;
  const lv = (arr?: { px: Amount; qty: string }[]): Level[] =>
    (arr ?? [])
      .map((l) => [num(l.px?.value), num(l.qty)] as [number | null, number | null])
      .filter((l): l is Level => l[0] !== null && l[1] !== null && l[1] > 0);
  const yesBids = lv(d.bids).sort((a, b) => b[0] - a[0]).slice(0, DEPTH_LEVELS);
  const yesAsks = lv(d.offers).sort((a, b) => a[0] - b[0]).slice(0, DEPTH_LEVELS);
  const bb = yesBids[0]?.[0] ?? null;
  const ba = yesAsks[0]?.[0] ?? null;
  return {
    venue: "polyus",
    marketId: slug,
    readAt,
    source: "book",
    yesBid: bb,
    yesAsk: ba,
    noBid: ba === null ? null : r4(1 - ba),
    noAsk: bb === null ? null : r4(1 - bb),
    lastPrice: num(d.stats?.lastTradePx?.value),
    yesBidSize: yesBids[0]?.[1] ?? null,
    yesAskSize: yesAsks[0]?.[1] ?? null,
    yesBids,
    yesAsks,
    volume: num(d.stats?.sharesTraded),
    volume24h: null,
    openInterest: num(d.stats?.openInterest),
    status: d.state ?? null,
  };
}

export function parsePolyResolution(
  m: PolyUsMarket,
  settlement: { slug: string; settlement: number | string } | null,
): ResolutionRecord | null {
  if (m.status !== "MARKET_STATUS_RESOLVED" || !settlement) return null;
  const v = num(settlement.settlement);
  if (v === null) return null;
  const outcome: ResolutionRecord["outcome"] = v === 1 ? "yes" : v === 0 ? "no" : "scalar";
  return {
    venue: "polyus",
    marketId: m.slug,
    outcome,
    settlementValue: v,
    resolvedAt: null, // the API publishes no settlement time; seen_at records when we first read it
    source: "Polymarket US API GET /v1/markets/{slug}/settlement",
    venueStatus: m.status ?? null,
    raw: { market: stripVolatilePoly(m), settlement },
  };
}

// ---- network ----

export async function fetchPolyMarketsPage(
  offset: number,
  limit: number,
  opts: GetOptions,
  filter: { active?: boolean; closed?: boolean } = { active: true, closed: false },
) {
  const u = new URL(`${POLYUS_GATEWAY}/v1/markets`);
  u.searchParams.set("limit", String(limit));
  u.searchParams.set("offset", String(offset));
  if (filter.active !== undefined) u.searchParams.set("active", String(filter.active));
  if (filter.closed !== undefined) u.searchParams.set("closed", String(filter.closed));
  return getJson<{ markets: PolyUsMarket[] }>(u.toString(), opts);
}

export async function fetchPolyBook(slug: string, opts: GetOptions) {
  return getJson<PolyUsBook>(`${POLYUS_GATEWAY}/v1/markets/${encodeURIComponent(slug)}/book`, opts);
}

export async function fetchPolyMarketBySlugs(slugs: string[], opts: GetOptions) {
  const u = new URL(`${POLYUS_GATEWAY}/v1/markets`);
  for (const s of slugs) u.searchParams.append("slug", s);
  u.searchParams.set("limit", String(slugs.length));
  return getJson<{ markets: PolyUsMarket[] }>(u.toString(), opts);
}

export async function fetchPolySettlement(slug: string, opts: GetOptions) {
  return getJson<{ slug: string; settlement: number | string }>(
    `${POLYUS_GATEWAY}/v1/markets/${encodeURIComponent(slug)}/settlement`,
    opts,
  );
}
