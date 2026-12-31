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
  // Added 2026-12-01 (second batch). Container results from plain curl that day.
  { name: "Open-Meteo ensemble", url: "https://ensemble-api.open-meteo.com/v1/ensemble?latitude=40.78&longitude=-73.97&daily=temperature_2m_max&models=gfs_seamless&temperature_unit=fahrenheit&timezone=America%2FNew_York&forecast_days=3", use: "weather ensemble members", container: "rate-limited (HTTP 429: daily limit for this shared address)" },
  { name: "Deribit options", url: "https://www.deribit.com/api/v2/public/get_book_summary_by_currency?currency=BTC&kind=option", use: "BTC/ETH options-implied ranges", container: "answers (HTTP 200, JSON)" },
  { name: "Alpaca options", url: "https://data.alpaca.markets/v1beta1/options/snapshots/SPY?limit=1", use: "stock and index options-implied ranges", container: "needs a key (HTTP 401)" },
  { name: "Metaculus API", url: "https://www.metaculus.com/api/posts/?limit=1", use: "community forecasts", container: "needs a key (HTTP 403: API only for authenticated users)" },
  { name: "Manifold API", url: "https://api.manifold.markets/v0/markets?limit=1", use: "play-money forecasts", container: "answers (HTTP 200, JSON)" },
  { name: "PredictIt market data", url: "https://www.predictit.org/api/marketdata/all/", use: "third real-money venue", container: "answers (HTTP 200, JSON)" },
  { name: "BEA API", url: "https://apps.bea.gov/api/data?method=GetDataSetList&ResultFormat=JSON", use: "GDP, PCE", container: "needs a key (BEA error: invalid UserID)" },
  { name: "Census API", url: "https://api.census.gov/data/timeseries/eits/marts?get=cell_value,time_slot_id&time=2026", use: "retail sales, housing", container: "needs a key (Missing Key page)" },
  { name: "EIA API", url: "https://api.eia.gov/v2/petroleum/pri/gnd/data/?frequency=weekly&length=1", use: "gasoline and oil prices (now read through FRED)", container: "needs a key (HTTP 403: API_KEY_MISSING)" },
  { name: "Freddie Mac PMMS", url: "https://www.freddiemac.com/pmms/docs/PMMS_history.csv", use: "weekly mortgage rates", container: "answers (HTTP 200, CSV)" },
  { name: "NY Fed SOFR", url: "https://markets.newyorkfed.org/api/rates/secured/sofr/last/1.json", use: "SOFR", container: "answers (HTTP 200, JSON)" },
  { name: "NY Fed EFFR", url: "https://markets.newyorkfed.org/api/rates/unsecured/effr/last/1.json", use: "fed funds effective rate", container: "answers (HTTP 200, JSON)" },
  { name: "Treasury yield curve XML", url: "https://home.treasury.gov/sites/default/files/interest-rates/yield.xml", use: "daily yield curve", container: "not asked yet (the older CSV address answers 404)" },
  { name: "Philadelphia Fed SPF", url: "https://www.philadelphiafed.org/-/media/FRBP/Assets/Surveys-And-Data/survey-of-professional-forecasters/annual-historical-values-by-survey-date-selected-variables.xlsx", use: "professional forecasters' consensus", container: "page answers (HTTP 200); file linked from it" },
  { name: "NOAA Climate Data Online", url: "https://www.ncei.noaa.gov/cdo-web/api/v2/datasets", use: "official station records", container: "needs a key (HTTP 400: token required)" },
  { name: "National Hurricane Center", url: "https://www.nhc.noaa.gov/CurrentStorms.json", use: "hurricane markets", container: "answers (HTTP 200, JSON)" },
  { name: "USGS earthquakes", url: "https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/all_day.geojson", use: "earthquake markets", container: "answers (HTTP 200, GeoJSON)" },
  { name: "NASA GISTEMP", url: "https://data.giss.nasa.gov/gistemp/tabledata_v4/GLB.Ts+dSST.csv", use: "monthly global temperature", container: "answers (HTTP 200, CSV)" },
  { name: "NOAA global temperature", url: "https://www.ncei.noaa.gov/access/monitoring/climate-at-a-glance/global/time-series/globe/land_ocean/1/10/1850-2026/data.csv", use: "monthly global temperature", container: "answers (HTTP 200, CSV)" },
  { name: "Congress.gov API", url: "https://api.congress.gov/v3/bill?limit=1", use: "bill status", container: "needs a key (HTTP 403: API_KEY_MISSING)" },
  { name: "Federal Register API", url: "https://www.federalregister.gov/api/v1/documents.json?per_page=1", use: "executive orders and rules", container: "answers (HTTP 200, JSON)" },
  { name: "CourtListener API", url: "https://www.courtlistener.com/api/rest/v4/search/?q=tariff", use: "court rulings", container: "needs a key (HTTP 401)" },
  { name: "Wikipedia pageviews", url: "https://wikimedia.org/api/rest_v1/metrics/pageviews/per-article/en.wikipedia/all-access/user/Bitcoin/daily/20261120/20261130", use: "attention", container: "rate-limited (HTTP 429: too many requests from this shared address)" },
  { name: "Wikipedia API (polling tables)", url: "https://en.wikipedia.org/w/api.php?action=parse&page=Nationwide_opinion_polling_for_the_2028_United_States_presidential_election&prop=sections&format=json", use: "polls", container: "rate-limited (HTTP 429)" },
  { name: "YouTube Data API", url: "https://www.googleapis.com/youtube/v3/videos?part=statistics&id=dQw4w9WgXcQ", use: "view counts", container: "needs a key (HTTP 403)" },
  { name: "Apple app store charts", url: "https://rss.applemarketingtools.com/api/v2/us/apps/top-free/10/apps.json", use: "app rankings", container: "answers (HTTP 200, JSON)" },
  { name: "Google Play charts", url: "https://play.google.com/store/apps/top", use: "app rankings (no official API; web page only)", container: "answers (HTTP 200, web page)" },
  { name: "Google Trends RSS", url: "https://trends.google.com/trending/rss?geo=US", use: "trending searches (no official API)", container: "answers (HTTP 200, RSS)" },
  { name: "The Odds API", url: "https://api.the-odds-api.com/v4/sports/", use: "sportsbook lines (paper study)", container: "needs a key (HTTP 401)" },
  { name: "Box Office Mojo", url: "https://www.boxofficemojo.com/weekend/", use: "box office settlement source", container: "answers (HTTP 200, web page)" },
  { name: "The Numbers", url: "https://www.the-numbers.com/weekend-box-office-chart", use: "box office", container: "answers (HTTP 200, web page)" },
  { name: "Billboard charts", url: "https://www.billboard.com/charts/hot-100/", use: "music chart settlement source", container: "answers (HTTP 200, web page)" },
  { name: "Rotten Tomatoes", url: "https://www.rottentomatoes.com/browse/movies_in_theaters/", use: "review scores settlement source", container: "answers (HTTP 200, web page)" },
  { name: "Truth Social", url: "https://truthsocial.com/api/v1/accounts/107780257626128497/statuses?limit=1", use: "Trump posts markets", container: "refused by the site (HTTP 403)" },
];

/** Read an answer the same way everywhere. Pure, so it is tested. */
export function classify(status: number | null, contentType: string, bodyStart: string): ProbeVerdict {
  const b = bodyStart.toLowerCase();
  if (status === null) return "no answer";
  if (status === 410) return "gone";
  if (status === 429) return "rate-limited";
  if ((status === 400 && /api_key/.test(b)) || (status === 401 && /authoriz|api key|credential|unauthori/.test(b))) return "needs a key";
  if (status === 401) return "refused by the site";
  if (status === 403 && /api_key_missing|authenticated users|api token|token parameter|api key is missing/.test(b)) return "needs a key";
  if (status === 403 || status === 451) return "refused by the site";
  if (status >= 200 && status < 400) {
    if (/request_not_processed|daily threshold/.test(b)) return "rate-limited";
    if (/invalid userid|<title>missing key<\/title>|token parameter is required/.test(b)) return "needs a key";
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
  // A changed list of hosts is asked at once, not after a day.
  const listKey = PROBE_TARGETS.map((t) => t.name).join("|");
  if (Date.now() - last < PROBE_EVERY_HOURS * 3600_000 && ctx.state.results && ctx.state.listKey === listKey) {
    return { outcome: "skipped", processed: 0, note: "probed in the last 24 hours" };
  }
  // All at once, each with its own 15-second limit, so one slow host cannot hold up the rest.
  const results = await Promise.all(PROBE_TARGETS.map(probeOne));
  for (const r of results) {
    logLine({ probe: { name: r.name, fromVercel: r.verdict, status: r.status, contentType: r.contentType, side: r.side, container: r.container, detail: r.detail.slice(0, 120) } });
  }
  const done = results.length === PROBE_TARGETS.length;
  await ctx.saveState({ lastRunAt: done ? new Date().toISOString() : ctx.state.lastRunAt ?? null, results, listKey });
  const count = (v: ProbeVerdict) => results.filter((r) => r.verdict === v).length;
  return {
    outcome: done ? "done" : "partial",
    processed: results.length,
    note: `${results.length} host(s) asked from Vercel: ${count("answers")} answer, ${count("needs a key")} need a key, ${count("refused by the site")} refused by the site, ${count("rate-limited")} rate-limited, ${count("gone")} gone, ${count("no answer")} no answer`,
    health: [{ source: "probe.hosts", ok: true, detail: { asked: results.length, answers: count("answers"), refused: count("refused by the site") } }],
  };
}

export const runProbe = () => runJob("probe.hosts", ["probe.hosts"], probeJob, 40_000);
