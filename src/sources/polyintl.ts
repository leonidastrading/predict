import { getJson, type GetOptions } from "@/lib/http";
import { CANDIDATE_RULES, findCandidates, tokenize } from "@/desks/gap/candidates";

// International Polymarket (polymarket.com), read only, as a reference price.
// Docs checked 2026-12-03: https://docs.polymarket.com/api-reference/markets/list-markets
//   Base https://gamma-api.polymarket.com, public data, no key. GET /markets
//   takes limit/offset, order, ascending and closed (default false: open
//   markets only) and returns a bare JSON array. A live read on 2026-12-03
//   showed `outcomes` and `outcomePrices` as JSON-encoded strings
//   ('["Yes", "No"]', '["0.0095", "0.9905"]'), bestBid/bestAsk as numbers,
//   and at most 100 markets a page whatever limit is asked for.
// US users cannot trade there (the site sends them to polymarket.us), so it is
// never a venue for calls: its prices are logged beside the watched markets.

export const GAMMA_BASE = "https://gamma-api.polymarket.com";

export const POLYINTL_RULES = {
  everyHours: 1,
  /** Pages of 100 markets read each run, busiest first. */
  pages: 15,
  /** Lowest text similarity worth logging. */
  minScore: 0.6,
  /** Share of the shorter question's meaningful words that must appear in the other. */
  minWordShare: 0.75,
  /** Deadlines further apart than this are not the same question. */
  maxCloseGapDays: 3,
  /** A bid-ask spread wider than this gives no useful midpoint; the last trade is used instead. */
  maxSpread: 0.1,
  /** Differences of this size or more are listed. */
  flagAt: 0.1,
} as const;

export interface GammaMarket {
  id?: string;
  question?: string | null;
  slug?: string | null;
  outcomes?: string | null;
  outcomePrices?: string | null;
  bestBid?: number | null;
  bestAsk?: number | null;
  lastTradePrice?: number | null;
  volume24hr?: number | null;
  endDate?: string | null;
  closed?: boolean | null;
  active?: boolean | null;
  acceptingOrders?: boolean | null;
  sportsMarketType?: string | null;
  gameId?: string | null;
  events?: { slug?: string | null }[] | null;
}

export interface IntlQuestion {
  id: string;
  text: string;
  /** The international crowd's chance of YES. */
  p: number;
  /** How p was read: the bid-ask midpoint, else the last trade. */
  basis: "midpoint" | "last trade";
  bid: number | null;
  ask: number | null;
  volume24h: number | null;
  closeTime: Date | null;
  url: string;
}

const jsonList = (s: string | null | undefined): unknown[] => {
  if (!s) return [];
  try {
    const v = JSON.parse(s);
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
};
const fin = (x: unknown): number | null => (typeof x === "number" && Number.isFinite(x) ? x : typeof x === "string" && x.trim() !== "" && Number.isFinite(Number(x)) ? Number(x) : null);

/** Open YES/NO markets, sports left out, each with its chance of YES. */
export function parseGamma(rows: GammaMarket[]): IntlQuestion[] {
  const out: IntlQuestion[] = [];
  for (const m of rows ?? []) {
    if (m.closed || m.active === false || m.acceptingOrders === false) continue;
    if (m.sportsMarketType || m.gameId) continue;
    const outcomes = jsonList(m.outcomes);
    if (outcomes.length !== 2 || outcomes[0] !== "Yes" || outcomes[1] !== "No") continue;
    if (!m.question || !m.id) continue;
    // Temperature markets name a city, not the station that settles them, and the
    // two venues can settle on different stations (seen 2026-12-03: Chicago,
    // where Polymarket US settles on Midway). The weather desk covers them.
    if (/\btemperature\b/i.test(m.question)) continue;
    const bid = fin(m.bestBid);
    const ask = fin(m.bestAsk);
    let p: number | null = null;
    let basis: IntlQuestion["basis"] = "midpoint";
    if (bid !== null && ask !== null && bid > 0 && ask < 1 && ask >= bid && ask - bid <= POLYINTL_RULES.maxSpread) p = (bid + ask) / 2;
    else {
      p = fin(m.lastTradePrice) ?? fin(jsonList(m.outcomePrices)[0]);
      basis = "last trade";
    }
    if (p === null || p < 0 || p > 1) continue;
    const eventSlug = m.events?.[0]?.slug;
    const end = m.endDate ? new Date(m.endDate) : null;
    out.push({
      id: `polyintl:${m.id}`,
      text: m.question,
      p: Math.round(p * 1e4) / 1e4,
      basis,
      bid,
      ask,
      volume24h: fin(m.volume24hr),
      closeTime: end && Number.isFinite(end.getTime()) ? end : null,
      url: eventSlug ? `https://polymarket.com/event/${eventSlug}` : `https://polymarket.com/market/${m.slug ?? ""}`,
    });
  }
  return out;
}

export async function fetchGammaPage(offset: number, opts: GetOptions): Promise<GammaMarket[]> {
  const u = new URL(`${GAMMA_BASE}/markets`);
  u.searchParams.set("closed", "false");
  u.searchParams.set("limit", "100");
  u.searchParams.set("offset", String(offset));
  u.searchParams.set("order", "volume24hr");
  u.searchParams.set("ascending", "false");
  return getJson<GammaMarket[]>(u.toString(), opts);
}

const isYear = (n: number) => Number.isInteger(n) && n >= 2000 && n <= 2100;
const numbersIn = (text: string) =>
  tokenize(text)
    .filter((t) => /^\d+(\.\d+)?$/.test(t))
    .map(Number)
    .filter((n) => !isYear(n));

/**
 * The numbers two questions name must agree, so that "above $59,000" never
 * meets "above $59,250": every number in the international question must be
 * in ours, and every number above 31 in ours (a threshold, not a day of the
 * month or an hour) must be in theirs. Years are left out.
 */
export function numbersAgree(theirs: string, ours: string): boolean {
  const t = new Set(numbersIn(theirs));
  const o = new Set(numbersIn(ours));
  for (const n of t) if (!o.has(n)) return false;
  for (const n of o) if (n > 31 && !t.has(n)) return false;
  return true;
}

const NEGATION = /\b(no|not|never|none|zero|without)\b/;

/**
 * The two questions must be about the same thing, not just share a name:
 * most of the shorter question's meaningful words must be in the longer one
 * ("Xi Jinping out before 2027?" does not meet "Will Xi Jinping be Time
 * Person of the Year?"), and both or neither must say "no", "not" and the like
 * ("no Fed rate cuts" does not meet "Fed cuts rates exactly 2 times").
 */
export function wordsAgree(theirs: string, ours: string, minShare = POLYINTL_RULES.minWordShare): boolean {
  const t = new Set(tokenize(theirs));
  const o = new Set(tokenize(ours));
  const [small, big] = t.size <= o.size ? [t, o] : [o, t];
  if (small.size === 0) return false;
  let shared = 0;
  for (const w of small) if (big.has(w)) shared += 1;
  if (shared / small.size < minShare) return false;
  return NEGATION.test(theirs.toLowerCase()) === NEGATION.test(ours.toLowerCase());
}

export interface IntlMatch {
  q: IntlQuestion;
  score: number;
}

/** The best international question for each of our markets: text alike, the same numbers and negations, deadlines within a few days. */
export function matchIntl(
  ours: { key: string; text: string; closeTime: Date | null }[],
  intl: IntlQuestion[],
  rules: { minScore: number; maxCloseGapDays: number } = POLYINTL_RULES,
): Map<string, IntlMatch> {
  const cands = findCandidates(
    ours.map((o) => ({ id: o.key, text: o.text, closeTime: o.closeTime })),
    intl.map((x) => ({ id: x.id, text: x.text, closeTime: x.closeTime })),
    { ...CANDIDATE_RULES, minScore: rules.minScore, maxCloseGapDays: rules.maxCloseGapDays, topK: 5, keepWithinOfBest: 0 },
  );
  const byId = new Map(intl.map((x) => [x.id, x]));
  const oursText = new Map(ours.map((o) => [o.key, o.text]));
  const out = new Map<string, IntlMatch>();
  for (const c of cands) {
    const q = byId.get(c.kalshiId)!;
    const text = oursText.get(c.polyusId) ?? "";
    if (!numbersAgree(q.text, text) || !wordsAgree(q.text, text)) continue;
    const have = out.get(c.polyusId);
    if (!have || have.score < c.score) out.set(c.polyusId, { q, score: c.score });
  }
  return out;
}
