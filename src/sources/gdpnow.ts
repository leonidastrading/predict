// Atlanta Fed GDPNow: a public, read-only data source.
// Checked against the live site on 2026-12-01.
//   Page: https://www.atlantafed.org/research-and-data/data/gdpnow
//   Feed: https://www.atlantafed.org/en/rss/GDPNow  (linked from the page as "GDPNow RSS Feed")
// Each feed item is one update. Its description starts: "The GDPNow model
// estimate for real GDP growth (seasonally adjusted annual rate) in the
// fourth quarter of 2026 is 2.9 percent on November 25, ..."

import { getText, type GetOptions } from "@/lib/http";

export const GDPNOW_PAGE = "https://www.atlantafed.org/research-and-data/data/gdpnow";
export const GDPNOW_FEED = "https://www.atlantafed.org/en/rss/GDPNow";

export interface GdpNowcast {
  /** "2026Q4" */
  quarter: string;
  /** Real GDP growth, seasonally adjusted annual rate, percent. */
  value: number;
  /** The date the source gives in its sentence, as written ("November 25"). */
  asOfText: string;
  /** The feed item's own publication time. */
  published: Date;
}

const QUARTER: Record<string, number> = { first: 1, second: 2, third: 3, fourth: 4 };

const tag = (xml: string, name: string) => new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(xml)?.[1]?.trim() ?? null;

/** The newest update in the feed. Throws when the sentence is not the one checked above. */
export function parseGdpNowFeed(xml: string): GdpNowcast {
  const item = /<item>([\s\S]*?)<\/item>/.exec(xml)?.[1];
  if (!item) throw new Error("GDPNow feed: no items");
  const description = tag(item, "description") ?? "";
  const pub = tag(item, "pubDate");
  const m =
    /real GDP growth \(seasonally adjusted annual rate\) in the (first|second|third|fourth) quarter of (20\d\d) is (-?\d+(?:\.\d+)?) percent on ([A-Z][a-z]+ \d{1,2})/.exec(
      description,
    );
  if (!m) throw new Error("GDPNow feed: the newest item does not state the estimate in the expected sentence");
  const published = pub ? new Date(pub) : new Date(NaN);
  if (Number.isNaN(published.getTime())) throw new Error("GDPNow feed: the newest item has no readable publication time");
  return { quarter: `${m[2]}Q${QUARTER[m[1]!]}`, value: Number(m[3]), asOfText: m[4]!, published };
}

export async function fetchGdpNow(opts: GetOptions): Promise<GdpNowcast> {
  return parseGdpNowFeed(await getText(GDPNOW_FEED, { retries: 1, ...opts }));
}
