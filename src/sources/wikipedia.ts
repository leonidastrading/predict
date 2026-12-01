import { contactUserAgent } from "@/lib/contact";
import { getJson, type GetOptions } from "@/lib/http";

// Wikipedia attention, logged only (no calls). Two public Wikimedia APIs:
// - en.wikipedia.org/w/api.php?action=opensearch: a name to its article.
// - wikimedia.org/api/rest_v1/metrics/pageviews/per-article: daily views of
//   an article by people (agent "user"), as items[].timestamp (YYYYMMDD00)
//   and items[].views.
// Wikimedia asks automated clients to send a descriptive User-Agent with a way
// to reach the operator: the owner's contact comes from CONTACT_EMAIL in Vercel.

const headers = () => {
  const ua = contactUserAgent();
  return { "user-agent": ua, "api-user-agent": ua };
};

/** A market subject that reads like a name: two to five capitalised words, nothing else. */
export function looksLikeName(s: string | null | undefined): string | null {
  const t = (s ?? "").trim().replace(/\s+/g, " ");
  if (!/^([A-Z][\p{L}'.-]*\s){1,4}[A-Z][\p{L}'.-]*$/u.test(t)) return null;
  if (/^(Yes|No|Above|Below|Over|Under|Other|Any|None)\b/.test(t)) return null;
  return t;
}

/** The article a name opens on Wikipedia, or null. */
export async function resolveArticle(name: string, opts: GetOptions): Promise<string | null> {
  const url = `https://en.wikipedia.org/w/api.php?action=opensearch&search=${encodeURIComponent(name)}&limit=1&namespace=0&format=json`;
  const j = await getJson<[string, string[], string[], string[]]>(url, { ...opts, headers: headers() });
  return j?.[1]?.[0] ?? null;
}

const ymd = (d: Date) => d.toISOString().slice(0, 10).replace(/-/g, "");

export interface DailyViews {
  day: string;
  views: number;
}

export function parsePageviews(j: { items?: { timestamp?: string; views?: number }[] }): DailyViews[] {
  return (j.items ?? [])
    .filter((i) => typeof i.timestamp === "string" && typeof i.views === "number")
    .map((i) => ({ day: `${i.timestamp!.slice(0, 4)}-${i.timestamp!.slice(4, 6)}-${i.timestamp!.slice(6, 8)}`, views: i.views! }));
}

/** Daily views by people for the last `days` full days. */
export async function fetchPageviews(article: string, days: number, opts: GetOptions, now: Date = new Date()): Promise<DailyViews[]> {
  const end = new Date(now.getTime() - 86_400_000);
  const start = new Date(end.getTime() - (days - 1) * 86_400_000);
  const title = encodeURIComponent(article.replace(/ /g, "_"));
  const url = `https://wikimedia.org/api/rest_v1/metrics/pageviews/per-article/en.wikipedia/all-access/user/${title}/daily/${ymd(start)}/${ymd(end)}`;
  return parsePageviews(await getJson(url, { ...opts, headers: headers() }));
}
