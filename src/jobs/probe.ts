import { logLine } from "@/lib/log";
import { runJob, type JobContext, type JobResult } from "@/jobs/runner";

// Which sources answer, from where. Some hosts refused this tool's build
// container; that says nothing about Vercel, where the jobs really run. Once a
// day this job asks every such host the same plain GET from Vercel production
// and records what came back, beside what the build container saw, so each
// refusal can be put on the right side: the site, or the container.
// Nothing here is a key: keyed services are asked without one, and a "needs a
// key" answer is itself the result.

export type ProbeVerdict = "answers" | "needs a key" | "refused by the site" | "rate-limited" | "no answer" | "gone" | "other";

export interface ProbeTarget {
  name: string;
  url: string;
  use: string;
  /** What the build container got on 2026-12-01 (plain curl, same user agent). */
  container: string;
}

export const PROBE_TARGETS: ProbeTarget[] = [
  { name: "FRED API", url: "https://api.stlouisfed.org/fred/series/observations?series_id=ICSA&file_type=json&limit=1", use: "released figures (CPI, GDP, jobs, claims)", container: "needs a key (HTTP 400: api_key not set)" },
  { name: "FRED website", url: "https://fred.stlouisfed.org/series/ICSA", use: "series pages and docs", container: "no answer (timed out)" },
  { name: "BLS API", url: "https://api.bls.gov/publicAPI/v2/timeseries/data/CES0000000001", use: "BLS series without a key", container: "refused: daily limit for keyless callers reached (HTTP 200 with REQUEST_NOT_PROCESSED)" },
  { name: "BLS website", url: "https://www.bls.gov/schedule/news_release/empsit.htm", use: "release schedule and API docs", container: "refused by the site (HTTP 403)" },
  { name: "BLS news RSS", url: "https://www.bls.gov/feed/bls_latest.rss", use: "official release headlines", container: "refused by the site (HTTP 403)" },
  { name: "Atlanta Fed GDPNow file", url: "https://www.atlantafed.org/-/media/Project/Atlanta/FRBA/Documents/research-and-data/data/gdpnow/GDPTrackingModelDataAndForecasts.xlsx", use: "GDPNow and its track record", container: "answers (HTTP 200, xlsx)" },
  { name: "Atlanta Fed Market Probability Tracker file", url: "https://www.atlantafed.org/-/media/Project/Atlanta/FRBA/Documents/research-and-data/data/market-probability-tracker/mpt_histdata.xlsx", use: "Fed rate probabilities", container: "answers (HTTP 200, xlsx)" },
  { name: "NY Fed Staff Nowcast file", url: "https://www.newyorkfed.org/medialibrary/Research/Interactives/Data/NowCast/Downloads/New-York-Fed-Staff-Nowcast_download_data.xlsx", use: "GDP nowcast", container: "answers (HTTP 200, xlsx)" },
  { name: "CME FedWatch", url: "https://www.cmegroup.com/markets/interest-rates/cme-fedwatch-tool.html", use: "Fed rate probabilities", container: "refused by the site (HTTP 403: IP blocked for suspected scraping)" },
  { name: "ADP employment report", url: "https://adpemploymentreport.com/", use: "payrolls input", container: "answers, but the page is a script app with no data in it" },
  { name: "Trading Economics calendar", url: "https://api.tradingeconomics.com/calendar/country/united%20states?f=json", use: "consensus forecasts", container: "gone: guest access discontinued (HTTP 410); paid plans only" },
  { name: "Investing.com calendar", url: "https://www.investing.com/economic-calendar/", use: "consensus forecasts", container: "refused by the site (HTTP 403)" },
  { name: "MarketWatch calendar", url: "https://www.marketwatch.com/economy-politics/calendar", use: "consensus forecasts", container: "refused by the site (HTTP 401)" },
  { name: "Alpaca news API", url: "https://data.alpaca.markets/v1beta1/news?limit=1", use: "news wire", container: "needs a key (HTTP 401)" },
  { name: "Google News RSS", url: "https://news.google.com/rss?hl=en-US&gl=US&ceid=US:en", use: "headlines", container: "answers (HTTP 200, RSS)" },
  { name: "PR Newswire RSS", url: "https://www.prnewswire.com/rss/news-releases-list.rss", use: "press releases", container: "answers (HTTP 200, RSS)" },
  { name: "GlobeNewswire RSS", url: "https://www.globenewswire.com/RssFeed/subjectcode/24-Earnings/feedTitle/GlobeNewswire%20-%20Earnings", use: "press releases", container: "refused by the site (HTTP 403: Access Denied)" },
  { name: "Business Wire RSS", url: "https://feed.businesswire.com/rss/home/?rss=G1QFDERJXkJeEFpRWQ==", use: "press releases", container: "gone: the feed says it was deactivated by the administrator" },
  { name: "AP News", url: "https://apnews.com/hub/ap-top-news", use: "headlines", container: "refused by the site (HTTP 403: Cloudflare challenge)" },
  { name: "CNBC RSS", url: "https://www.cnbc.com/id/100003114/device/rss/rss.html", use: "headlines (in use)", container: "refused by the site (HTTP 403)" },
  { name: "BBC RSS", url: "https://feeds.bbci.co.uk/news/rss.xml", use: "headlines (in use)", container: "answers to curl; the container blocks the app's own requests to it" },
  { name: "Guardian RSS", url: "https://www.theguardian.com/us-news/rss", use: "headlines (in use)", container: "answers to curl; the container blocks the app's own requests to it" },
  { name: "Reddit public JSON", url: "https://www.reddit.com/r/economics/new.json?limit=1", use: "sentiment", container: "refused by the site (HTTP 403)" },
  { name: "Reddit OAuth API", url: "https://oauth.reddit.com/r/economics/new?limit=1", use: "sentiment, with a registered app", container: "refused by the site without a token (HTTP 403)" },
  { name: "Bluesky public AppView", url: "https://public.api.bsky.app/xrpc/app.bsky.feed.searchPosts?q=bitcoin&limit=1", use: "sentiment", container: "refused by the site (HTTP 403)" },
  { name: "Bluesky AppView", url: "https://api.bsky.app/xrpc/app.bsky.feed.searchPosts?q=bitcoin&limit=1", use: "sentiment", container: "answers (HTTP 200, JSON)" },
  { name: "Kalshi fee schedule PDF", url: "https://kalshi.com/docs/kalshi-fee-schedule.pdf", use: "fee rate confirmation", container: "rate-limited (HTTP 429)" },
];

/** Read an answer the same way everywhere. Pure, so it is tested. */
export function classify(status: number | null, contentType: string, bodyStart: string): ProbeVerdict {
  const b = bodyStart.toLowerCase();
  if (status === null) return "no answer";
  if (status === 410) return "gone";
  if (status === 429) return "rate-limited";
  if ((status === 400 && /api_key/.test(b)) || (status === 401 && /authoriz|api key|credential|unauthori/.test(b))) return "needs a key";
  if (status === 401) return "refused by the site";
  if (status === 403 || status === 451) return "refused by the site";
  if (status >= 200 && status < 400) {
    if (/request_not_processed|daily threshold/.test(b)) return "rate-limited";
    if (/deactivated by the administrator/.test(b)) return "gone";
    if (/just a moment|access denied|attention required/.test(b) && contentType.includes("html")) return "refused by the site";
    return "answers";
  }
  return "other";
}

export interface ProbeResult {
  name: string;
  verdict: ProbeVerdict;
  status: number | null;
  contentType: string;
  detail: string;
  container: string;
  /** Plain words: which side refuses, if any. */
  side: string;
}

export function sideOf(verdict: ProbeVerdict, container: string): string {
  const c = container.toLowerCase();
  const containerRefused = !c.startsWith("answers") || c.includes("blocks the app");
  if (verdict === "answers") return containerRefused ? "answers from Vercel: the refusal was the build container's side" : "answers from both";
  if (verdict === "needs a key") return "needs a key, from both";
  if (verdict === "no answer") return "no answer from Vercel";
  return `the site's side (${verdict} from Vercel too)`;
}

async function probeOne(t: ProbeTarget): Promise<ProbeResult> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15_000);
  let status: number | null = null;
  let contentType = "";
  let detail = "";
  let body = "";
  try {
    const res = await fetch(t.url, {
      method: "GET",
      headers: { "user-agent": "Mozilla/5.0 (research tool)", accept: "*/*" },
      redirect: "follow",
      signal: ctrl.signal,
      cache: "no-store",
    });
    status = res.status;
    contentType = res.headers.get("content-type") ?? "";
    body = contentType.includes("spreadsheet") ? "" : (await res.text()).slice(0, 2000);
    detail = body.replace(/\s+/g, " ").slice(0, 160);
  } catch (e) {
    detail = e instanceof Error ? e.message : String(e);
  } finally {
    clearTimeout(timer);
  }
  const verdict = classify(status, contentType, body || detail);
  return { name: t.name, verdict, status, contentType: contentType.split(";")[0] ?? "", detail, container: t.container, side: sideOf(verdict, t.container) };
}

export const PROBE_EVERY_HOURS = 24;

export async function probeJob(ctx: JobContext): Promise<JobResult> {
  const last = typeof ctx.state.lastRunAt === "string" ? Date.parse(ctx.state.lastRunAt) : 0;
  if (Date.now() - last < PROBE_EVERY_HOURS * 3600_000 && ctx.state.results) {
    return { outcome: "skipped", processed: 0, note: "probed in the last 24 hours" };
  }
  // All at once, each with its own 15-second limit, so one slow host cannot hold up the rest.
  const results = await Promise.all(PROBE_TARGETS.map(probeOne));
  for (const r of results) {
    logLine({ probe: { name: r.name, fromVercel: r.verdict, status: r.status, contentType: r.contentType, side: r.side, container: r.container, detail: r.detail.slice(0, 120) } });
  }
  const done = results.length === PROBE_TARGETS.length;
  await ctx.saveState({ lastRunAt: done ? new Date().toISOString() : ctx.state.lastRunAt ?? null, results });
  const count = (v: ProbeVerdict) => results.filter((r) => r.verdict === v).length;
  return {
    outcome: done ? "done" : "partial",
    processed: results.length,
    note: `${results.length} host(s) asked from Vercel: ${count("answers")} answer, ${count("needs a key")} need a key, ${count("refused by the site")} refused by the site, ${count("rate-limited")} rate-limited, ${count("gone")} gone, ${count("no answer")} no answer`,
    health: [{ source: "probe.hosts", ok: true, detail: { asked: results.length, answers: count("answers"), refused: count("refused by the site") } }],
  };
}

export const runProbe = () => runJob("probe.hosts", ["probe.hosts"], probeJob, 40_000);
