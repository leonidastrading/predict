// Public news feeds (RSS 2.0), read with GET only. Each feed in the news
// desk's list was fetched and its items checked on 2026-12-01: every one is
// an <rss> document whose <item> elements carry <title>, <link>, <guid>,
// <description> and <pubDate>.
// Only the headline, a short summary, the link and the times are kept.

import { getText, type GetOptions } from "@/lib/http";

export interface FeedItem {
  /** The feed's own id for the item (its guid, or the link when there is none). */
  key: string;
  title: string;
  /** Plain text, shortened. */
  summary: string | null;
  url: string | null;
  /** The feed's own time for the item, when it gives a readable one. */
  publishedAt: Date | null;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (m, code: string) => {
    if (code[0] === "#") {
      const n = code[1] === "x" || code[1] === "X" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
    }
    return ENTITIES[code.toLowerCase()] ?? m;
  });
}

/** Text of an element as plain words: CDATA unwrapped, entities decoded, markup removed. */
export function plainText(raw: string): string {
  const unwrapped = raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
  // Feeds often escape HTML inside the description, so decode, strip tags, and decode once more.
  const stripped = decodeEntities(unwrapped).replace(/<[^>]*>/g, " ");
  return decodeEntities(stripped).replace(/\s+/g, " ").trim();
}

const element = (xml: string, name: string): string | null => {
  const m = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`).exec(xml);
  return m ? m[1]! : null;
};

export const SUMMARY_CHARS = 400;

/** Every item of an RSS 2.0 feed. Throws when the document is not an RSS feed with items. */
export function parseFeed(xml: string): FeedItem[] {
  if (!/<rss[\s>]/.test(xml)) throw new Error("news feed: not an RSS document");
  const blocks = xml.match(/<item[\s>][\s\S]*?<\/item>/g) ?? [];
  const out: FeedItem[] = [];
  for (const b of blocks) {
    const title = plainText(element(b, "title") ?? "");
    if (!title) continue;
    const link = plainText(element(b, "link") ?? "") || null;
    const guid = plainText(element(b, "guid") ?? "") || link;
    if (!guid) continue;
    const summaryText = plainText(element(b, "description") ?? "");
    const pub = plainText(element(b, "pubDate") ?? "");
    const at = pub ? new Date(pub) : null;
    out.push({
      key: guid,
      title,
      summary: summaryText && summaryText !== title ? (summaryText.length > SUMMARY_CHARS ? `${summaryText.slice(0, SUMMARY_CHARS)}…` : summaryText) : null,
      url: link && /^https?:\/\//.test(link) ? link : null,
      publishedAt: at && !Number.isNaN(at.getTime()) ? at : null,
    });
  }
  return out;
}

export async function fetchFeed(url: string, opts: GetOptions): Promise<FeedItem[]> {
  return parseFeed(await getText(url, { retries: 1, timeoutMs: 12_000, ...opts }));
}
