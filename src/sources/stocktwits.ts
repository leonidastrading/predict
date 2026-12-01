// Stocktwits public symbol stream: a public, read-only source, no key.
// Checked against a live response on 2026-12-01:
//   GET https://api.stocktwits.com/api/2/streams/symbol/{symbol}.json
//   -> { response: { status: 200 }, messages: [{ id, created_at, entities: { sentiment: { basic: "Bullish" | "Bearish" } | null } }] }
// The stream returns the newest 30 messages. Some carry the poster's own
// "Bullish" or "Bearish" tag; most of the rest carry none.
// Only the counts are kept. No message text or user name is stored.

import { getJson, type GetOptions } from "@/lib/http";

export const STOCKTWITS_SYMBOLS = ["BTC.X", "ETH.X", "SOL.X"] as const;
export const stocktwitsUrl = (symbol: string) => `https://api.stocktwits.com/api/2/streams/symbol/${encodeURIComponent(symbol)}.json`;
export const stocktwitsPage = (symbol: string) => `https://stocktwits.com/symbol/${encodeURIComponent(symbol)}`;

export interface SentimentReading {
  symbol: string;
  messages: number;
  bullish: number;
  bearish: number;
  untagged: number;
  /** Bullish share of the tagged messages, 0 to 1; null when none is tagged. */
  bullishShare: number | null;
  newestAt: Date | null;
  oldestAt: Date | null;
  newestId: number | null;
}

interface Stream {
  response?: { status?: unknown };
  messages?: { id?: unknown; created_at?: unknown; entities?: { sentiment?: { basic?: unknown } | null } | null }[];
}

export function parseStream(symbol: string, json: unknown): SentimentReading {
  const s = json as Stream;
  if (!s || s.response?.status !== 200 || !Array.isArray(s.messages)) throw new Error(`Stocktwits ${symbol}: the reply is not a message stream`);
  let bullish = 0;
  let bearish = 0;
  const times: number[] = [];
  let newestId: number | null = null;
  for (const m of s.messages) {
    const tag = m.entities?.sentiment?.basic;
    if (tag === "Bullish") bullish += 1;
    else if (tag === "Bearish") bearish += 1;
    const t = typeof m.created_at === "string" ? Date.parse(m.created_at) : NaN;
    if (Number.isFinite(t)) times.push(t);
    if (typeof m.id === "number" && (newestId === null || m.id > newestId)) newestId = m.id;
  }
  const tagged = bullish + bearish;
  return {
    symbol,
    messages: s.messages.length,
    bullish,
    bearish,
    untagged: s.messages.length - tagged,
    bullishShare: tagged > 0 ? Math.round((bullish / tagged) * 1e4) / 1e4 : null,
    newestAt: times.length ? new Date(Math.max(...times)) : null,
    oldestAt: times.length ? new Date(Math.min(...times)) : null,
    newestId,
  };
}

export async function fetchSentiment(symbol: string, opts: GetOptions): Promise<SentimentReading> {
  return parseStream(symbol, await getJson<unknown>(stocktwitsUrl(symbol), { retries: 1, ...opts }));
}
