import { getJson, getText, type GetOptions } from "@/lib/http";

// Attention, logged only (no calls), no key:
// - Apple's App Store charts feed (rss.applemarketingtools.com/api/v2):
//   feed.updated, feed.results[] in chart order with id and name.
// - Google Trends daily trending searches RSS (trends.google.com/trending/rss):
//   item title and ht:approx_traffic ("5000+").
// Google Play has no public chart API; its web page is not read.

export const APPLE_CHARTS = {
  "top-free": "https://rss.applemarketingtools.com/api/v2/us/apps/top-free/50/apps.json",
  "top-paid": "https://rss.applemarketingtools.com/api/v2/us/apps/top-paid/50/apps.json",
} as const;
export const GOOGLE_TRENDS_RSS = "https://trends.google.com/trending/rss?geo=US";

export interface ChartEntry {
  rank: number;
  id: string;
  name: string;
  developer: string;
}

export function parseAppleChart(j: { feed?: { updated?: string; results?: { id?: string; name?: string; artistName?: string }[] } }): { updated: string | null; entries: ChartEntry[] } {
  return {
    updated: j.feed?.updated ?? null,
    entries: (j.feed?.results ?? []).map((r, i) => ({ rank: i + 1, id: r.id ?? "", name: r.name ?? "", developer: r.artistName ?? "" })),
  };
}

export interface Trend {
  query: string;
  approxTraffic: number | null;
}

export function parseTrends(xml: string): Trend[] {
  return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map((m) => {
    const t = /<title>([\s\S]*?)<\/title>/.exec(m[1]!)?.[1]?.trim() ?? "";
    const a = /<ht:approx_traffic>([\d,]+)\+?<\/ht:approx_traffic>/.exec(m[1]!)?.[1];
    return { query: t, approxTraffic: a ? Number(a.replace(/,/g, "")) : null };
  });
}

export async function fetchAppleChart(which: keyof typeof APPLE_CHARTS, opts: GetOptions) {
  return parseAppleChart(await getJson(APPLE_CHARTS[which], opts));
}

export async function fetchTrends(opts: GetOptions): Promise<Trend[]> {
  return parseTrends(await getText(GOOGLE_TRENDS_RSS, opts));
}
