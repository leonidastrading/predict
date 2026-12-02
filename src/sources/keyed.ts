import { getJson, getText, type GetOptions } from "@/lib/http";
import { num } from "@/lib/num";

// Nine keyed public APIs, read-only (GET only, through lib/http). Each key
// comes from a Vercel environment variable the owner sets; a key is never
// logged, stored or shown. Keys that an API accepts in a header are sent in
// the header; the rest go in the query string, and lib/http's errors show only
// the URL's origin and path. Every endpoint, parameter and field below is the
// one the service's own documentation names (read 2026-12-01); where the docs
// are silent the code says so and the logs show what came back.

export const KEY_NAMES = {
  metaculus: "METACULUS_API_TOKEN",
  bea: "BEA_API_KEY",
  census: "CENSUS_API_KEY",
  eia: "EIA_API_KEY",
  noaa: "NOAA_CDO_TOKEN",
  congress: "DATA_GOV_API_KEY",
  courtlistener: "COURTLISTENER_API_TOKEN",
  youtube: "YOUTUBE_API_KEY",
  odds: "ODDS_API_KEY",
} as const;

export type KeyedService = keyof typeof KEY_NAMES;
type Env = Record<string, string | undefined>;

export function keyFor(service: KeyedService, env: Env = process.env): string | null {
  const v = env[KEY_NAMES[service]]?.trim().replace(/^["']|["']$/g, "");
  return v ? v : null;
}

/** Any of the nine keys, wherever it appears in a message, replaced before the message is logged or stored. */
export function scrubKeys(text: string, env: Env = process.env): string {
  let out = text;
  for (const name of Object.values(KEY_NAMES)) {
    const v = env[name]?.trim().replace(/^["']|["']$/g, "");
    if (v && v.length >= 6) out = out.split(v).join("[key]");
  }
  return out;
}

const iso = (d: Date) => d.toISOString().slice(0, 10);

// ---- 1. Metaculus (www.metaculus.com/api/, OpenAPI spec) ----
// Header "Authorization: Token <token>". GET /api/posts/ with statuses,
// forecast_type, order_by, with_cp, limit. The community forecast is at
// question.aggregations.recency_weighted.latest. The docs do not say which
// field holds a binary question's probability; a forecaster's own binary
// forecast is written as forecast_values [1 - p, p], so the second value is
// read, and `centers` is logged beside it. For ordinary accounts the docs say
// the aggregate comes back null outside the bot-testing projects.

export interface MetaculusQuestion {
  id: string;
  text: string;
  p: number | null;
  url: string;
  forecasters: number | null;
  closeTime: string | null;
  centers: number[] | null;
}

interface MetaculusLatest {
  forecast_values?: number[] | null;
  centers?: number[] | null;
  forecaster_count?: number | null;
}
interface MetaculusPost {
  id?: number;
  title?: string;
  status?: string;
  question?: {
    id?: number;
    title?: string;
    type?: string;
    status?: string;
    scheduled_close_time?: string | null;
    aggregations?: { recency_weighted?: { latest?: MetaculusLatest | null } | null } | null;
  } | null;
}

export function parseMetaculus(j: { results?: MetaculusPost[] }): MetaculusQuestion[] {
  const out: MetaculusQuestion[] = [];
  for (const post of j.results ?? []) {
    const qn = post.question;
    if (!qn || qn.type !== "binary" || typeof post.id !== "number") continue;
    const latest = qn.aggregations?.recency_weighted?.latest ?? null;
    const fv = latest?.forecast_values;
    const p = Array.isArray(fv) && fv.length === 2 && typeof fv[1] === "number" && fv[1] >= 0 && fv[1] <= 1 ? fv[1] : null;
    out.push({
      id: `metaculus:${post.id}`,
      text: qn.title ?? post.title ?? "",
      p,
      url: `https://www.metaculus.com/questions/${post.id}/`,
      forecasters: typeof latest?.forecaster_count === "number" ? latest.forecaster_count : null,
      closeTime: qn.scheduled_close_time ?? null,
      centers: Array.isArray(latest?.centers) ? latest!.centers! : null,
    });
  }
  return out;
}

export async function fetchMetaculus(token: string, opts: GetOptions, limit = 100): Promise<MetaculusQuestion[]> {
  const url = `https://www.metaculus.com/api/posts/?statuses=open&forecast_type=binary&order_by=-forecasts_count&with_cp=true&limit=${limit}`;
  return parseMetaculus(await getJson(url, { ...opts, headers: { authorization: `Token ${token}` } }));
}

// ---- 2. BEA (apps.bea.gov/api/data, user guide of April 20, 2026) ----
// UserID in the query. method=GetData, DataSetName=NIPA, TableName=T10101
// ("Percent change in Real Gross Domestic Product"), Frequency=Q, Year=...
// Rows are BEAAPI.Results.Data[] with LineNumber, LineDescription,
// TimePeriod (YYYYQn) and DataValue (with commas). Errors come back inside
// BEAAPI.Results.Error.

export interface BeaRow {
  quarter: string;
  value: number;
  line: string;
}

interface BeaReply {
  BEAAPI?: { Results?: { Data?: { LineNumber?: string; LineDescription?: string; TimePeriod?: string; DataValue?: string }[]; Error?: { APIErrorCode?: string; APIErrorDescription?: string } } };
}

export function parseBeaGdp(j: BeaReply): BeaRow[] {
  const err = j.BEAAPI?.Results?.Error;
  if (err) throw new Error(`BEA error ${err.APIErrorCode ?? ""}: ${err.APIErrorDescription ?? "no description"}`);
  return (j.BEAAPI?.Results?.Data ?? [])
    .filter((d) => d.LineNumber === "1" && /^\d{4}Q[1-4]$/.test(d.TimePeriod ?? ""))
    .map((d) => ({ quarter: d.TimePeriod!, value: num((d.DataValue ?? "").replace(/,/g, "")), line: d.LineDescription ?? "" }))
    .filter((r): r is BeaRow => r.value !== null)
    .sort((a, b) => a.quarter.localeCompare(b.quarter));
}

export async function fetchBeaGdp(key: string, opts: GetOptions, now: Date = new Date()): Promise<BeaRow[]> {
  const y = now.getUTCFullYear();
  const url = `https://apps.bea.gov/api/data?UserID=${encodeURIComponent(key)}&method=GetData&DataSetName=NIPA&TableName=T10101&Frequency=Q&Year=${y - 1},${y}&ResultFormat=JSON`;
  return parseBeaGdp(await getJson(url, opts));
}
export const BEA_PAGE = "https://apps.bea.gov/iTable/?reqid=19&step=2&isuri=1&categories=survey";

// ---- 3. Census, Advance Monthly Retail Trade (api.census.gov/data/timeseries/eits/marts) ----
// key in the query. get=cell_value,time_slot_id,error_data; a predicate given
// with no value (category_code, data_type_code) returns every value, as in the
// EITS user guide's examples. The reply is an array of arrays whose first row
// is the column names. The guide names 441 and SM; the total (44X72) is
// picked from what comes back, and every code seen is logged.

export interface MartsRow {
  time: string;
  category: string;
  dataType: string;
  adjusted: string;
  value: number;
}

export function parseMarts(j: unknown): MartsRow[] {
  if (!Array.isArray(j) || j.length < 1 || !Array.isArray(j[0])) throw new Error("Census reply is not a table");
  const head = (j[0] as string[]).map(String);
  const col = (n: string) => head.indexOf(n);
  const [ti, ci, di, si, vi] = [col("time"), col("category_code"), col("data_type_code"), col("seasonally_adj"), col("cell_value")];
  if ([ti, ci, di, vi].some((i) => i < 0)) throw new Error(`Census reply lacks expected columns (has ${head.join(", ")})`);
  const out: MartsRow[] = [];
  for (const r of j.slice(1) as unknown[][]) {
    const value = num(String(r[vi] ?? "").replace(/,/g, ""));
    if (value === null) continue;
    out.push({ time: String(r[ti]), category: String(r[ci]), dataType: String(r[di]), adjusted: si >= 0 ? String(r[si]) : "", value });
  }
  return out;
}

/**
 * Month-over-month change of seasonally adjusted total retail and food
 * services sales: Census's own published percent change (data type MPCSM),
 * which is what markets settle on, and the change worked out from the levels
 * (SM) beside it as a check.
 */
export function retailChanges(rows: MartsRow[], category = "44X72"): { month: string; level: number; pch: number | null; published: number | null; fromLevels: number | null }[] {
  const pick = (dt: string) => rows.filter((r) => r.category === category && r.dataType === dt && r.adjusted === "yes");
  const official = new Map(pick("MPCSM").map((r) => [r.time, r.value]));
  const lv = pick("SM").sort((a, b) => a.time.localeCompare(b.time));
  return lv.map((r, i) => {
    const fromLevels = i > 0 && lv[i - 1]!.value > 0 ? Math.round((r.value / lv[i - 1]!.value - 1) * 1e5) / 1e3 : null;
    const published = official.get(r.time) ?? null;
    return { month: r.time, level: r.value, pch: published ?? fromLevels, published, fromLevels };
  });
}

export async function fetchMarts(key: string, opts: GetOptions, now: Date = new Date()): Promise<MartsRow[]> {
  const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 6, 1)).toISOString().slice(0, 7);
  const url = `https://api.census.gov/data/timeseries/eits/marts?get=cell_value,time_slot_id,error_data&category_code&data_type_code&seasonally_adj=yes&time=from+${from}&key=${encodeURIComponent(key)}`;
  return parseMarts(jsonOrPageText(await getText(url, opts), "Census"));
}

/** JSON, or an error that quotes what an HTML page said (Census answers a bad or inactive key with a page). */
export function jsonOrPageText(body: string, who: string): unknown {
  const t = body.trim();
  if (t.startsWith("<")) {
    const text = t.replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    throw new Error(`${who} answered with a web page instead of data: "${text.slice(0, 200)}"`);
  }
  return JSON.parse(t);
}
export const MARTS_PAGE = "https://www.census.gov/retail/sales.html";

// ---- 4. EIA API v2 (api.eia.gov/v2, documentation.php) ----
// api_key in the URL ("must always appear in the URL"). The petroleum routes
// and facets are not in the general docs; they were confirmed against the
// API's own replies: weekly U.S. regular retail gasoline (pri/gnd, duoarea
// NUS, product EPMR) and the daily WTI Cushing spot price (pri/spt, series RWTC).
// Rows are response.data[] with period, value (a string), units and
// series-description.

export interface EiaRow {
  period: string;
  value: number;
  units: string;
  description: string;
}

export function parseEia(j: { response?: { data?: { period?: string; value?: string | number | null; units?: string; "series-description"?: string }[] } }): EiaRow[] {
  return (j.response?.data ?? [])
    .map((d) => ({ period: d.period ?? "", value: num(d.value === null || d.value === undefined ? null : String(d.value)), units: d.units ?? "", description: d["series-description"] ?? "" }))
    .filter((r): r is EiaRow => r.value !== null && /^\d{4}-\d{2}-\d{2}$/.test(r.period));
}

export const EIA_SERIES = {
  gasoline: { route: "petroleum/pri/gnd", frequency: "weekly", facets: "facets[duoarea][]=NUS&facets[product][]=EPMR", subject: "us.gasoline.regular", page: "https://www.eia.gov/petroleum/gasdiesel/" },
  wti: { route: "petroleum/pri/spt", frequency: "daily", facets: "facets[series][]=RWTC", subject: "oil.wti.spot", page: "https://www.eia.gov/dnav/pet/hist/RWTCD.htm" },
} as const;

export async function fetchEia(key: string, which: keyof typeof EIA_SERIES, opts: GetOptions, length = 10): Promise<EiaRow[]> {
  const s = EIA_SERIES[which];
  const url = `https://api.eia.gov/v2/${s.route}/data/?api_key=${encodeURIComponent(key)}&frequency=${s.frequency}&data[0]=value&${s.facets}&sort[0][column]=period&sort[0][direction]=desc&length=${length}`;
  return parseEia(await getJson(url, { timeoutMs: 35_000, ...opts }));
}

// ---- 5. NOAA NCEI Climate Data Online v2 (cdo-web/webservices/v2) ----
// Header "token: <token>"; five requests a second, 10,000 a day.
// /stations?datasetid=GHCND&datatypeid=TMAX&extent=lat1,lon1,lat2,lon2 finds
// the daily-summary station at an airport; /data?datasetid=GHCND&stationid=
// &datatypeid=TMAX&datatypeid=TMIN&startdate&enddate&units=standard reads its
// daily highs and lows. Collections are results[] plus metadata.resultset.
// The docs show station items with id, name, mindate, maxdate and
// datacoverage; the fields of a /data item are not listed there.

export const CDO_BASE = "https://www.ncei.noaa.gov/cdo-web/api/v2";

export interface CdoStation {
  id: string;
  name: string;
  lat: number | null;
  lon: number | null;
  maxdate: string | null;
  coverage: number | null;
}

export function parseCdoStations(j: { results?: { id?: string; name?: string; latitude?: number; longitude?: number; maxdate?: string; datacoverage?: number }[] }): CdoStation[] {
  return (j.results ?? [])
    .filter((s) => typeof s.id === "string")
    .map((s) => ({ id: s.id!, name: s.name ?? "", lat: typeof s.latitude === "number" ? s.latitude : null, lon: typeof s.longitude === "number" ? s.longitude : null, maxdate: s.maxdate ?? null, coverage: typeof s.datacoverage === "number" ? s.datacoverage : null }));
}

/** The airport's own record: a first-order (USW) station nearest the point, among those still reporting. */
export function pickCdoStation(list: CdoStation[], lat: number, lon: number, now: Date = new Date()): CdoStation | null {
  const recent = iso(new Date(now.getTime() - 60 * 86_400_000));
  const live = list.filter((s) => !s.maxdate || s.maxdate.slice(0, 10) >= recent);
  const dist = (s: CdoStation) => (s.lat === null || s.lon === null ? 1e9 : (s.lat - lat) ** 2 + (s.lon - lon) ** 2);
  const ranked = [...live].sort((a, b) => Number(!a.id.startsWith("GHCND:USW")) - Number(!b.id.startsWith("GHCND:USW")) || dist(a) - dist(b));
  return ranked[0] ?? null;
}

export async function findCdoStation(token: string, lat: number, lon: number, opts: GetOptions): Promise<CdoStation | null> {
  const d = 0.08;
  const extent = [lat - d, lon - d, lat + d, lon + d].map((x) => x.toFixed(4)).join(",");
  const url = `${CDO_BASE}/stations?datasetid=GHCND&datatypeid=TMAX&extent=${extent}&limit=50`;
  return pickCdoStation(parseCdoStations(await getJson(url, { ...opts, headers: { token } })), lat, lon);
}

export interface CdoReading {
  day: string;
  kind: "tmax" | "tmin";
  value: number;
  attributes: string;
}

export function parseCdoData(j: { results?: { date?: string; datatype?: string; value?: number; attributes?: string }[] }): CdoReading[] {
  const out: CdoReading[] = [];
  for (const r of j.results ?? []) {
    if (typeof r.date !== "string" || typeof r.value !== "number") continue;
    const kind = r.datatype === "TMAX" ? "tmax" : r.datatype === "TMIN" ? "tmin" : null;
    if (!kind) continue;
    out.push({ day: r.date.slice(0, 10), kind, value: r.value, attributes: r.attributes ?? "" });
  }
  return out;
}

export async function fetchCdoDaily(token: string, stationId: string, days: number, opts: GetOptions, now: Date = new Date()): Promise<CdoReading[]> {
  const start = iso(new Date(now.getTime() - days * 86_400_000));
  const url = `${CDO_BASE}/data?datasetid=GHCND&stationid=${encodeURIComponent(stationId)}&datatypeid=TMAX&datatypeid=TMIN&startdate=${start}&enddate=${iso(now)}&units=standard&limit=1000`;
  return parseCdoData(await getJson(url, { ...opts, headers: { token } }));
}

// ---- 6. Congress.gov API v3 (api.congress.gov; api.data.gov key) ----
// The key goes in the X-Api-Key header (api.data.gov's developer manual).
// GET /v3/bill?format=json&limit=&fromDateTime= lists bills by update date.
// The /bill spec has no sort parameter; the default order is by latest action.

export interface BillRow {
  id: string;
  title: string;
  actionDate: string | null;
  action: string;
  updated: string | null;
}

export function parseBills(j: { bills?: { congress?: number; type?: string; number?: string; title?: string; latestAction?: { actionDate?: string; text?: string } | null; updateDate?: string }[] }): BillRow[] {
  return (j.bills ?? [])
    .filter((b) => b.congress && b.type && b.number)
    .map((b) => ({ id: `${b.congress}-${b.type!.toLowerCase()}-${b.number}`, title: b.title ?? "", actionDate: b.latestAction?.actionDate ?? null, action: b.latestAction?.text ?? "", updated: b.updateDate ?? null }));
}

/** The Congress in session on a date (the 119th runs from January 3, 2025 to January 3, 2027). */
export function congressOn(d: Date): number {
  const y = d.getUTCFullYear();
  const early = d.getUTCMonth() === 0 && d.getUTCDate() < 3;
  return Math.floor((y - (early ? 1 : 0) - 1789) / 2) + 1;
}

/**
 * Bills of the current Congress. The documented default order is by latest
 * action, so no update-date filter is used (it brought back old bills whose
 * records were merely refreshed); the job keeps the ones acted on recently.
 */
export async function fetchBills(key: string, now: Date, opts: GetOptions, limit = 250): Promise<BillRow[]> {
  const url = `https://api.congress.gov/v3/bill/${congressOn(now)}?format=json&limit=${limit}`;
  return parseBills(await getJson(url, { ...opts, headers: { "x-api-key": key } }));
}

/** The bill's public page on congress.gov, e.g. 119-hr-1 to /bill/119th-congress/house-bill/1. */
export function billPage(id: string): string {
  const [c, t, n] = id.split("-");
  const kinds: Record<string, string> = { hr: "house-bill", s: "senate-bill", hjres: "house-joint-resolution", sjres: "senate-joint-resolution", hconres: "house-concurrent-resolution", sconres: "senate-concurrent-resolution", hres: "house-resolution", sres: "senate-resolution" };
  const nth = (x: number) => (x % 100 >= 11 && x % 100 <= 13 ? "th" : ({ 1: "st", 2: "nd", 3: "rd" } as Record<number, string>)[x % 10] ?? "th");
  return `https://www.congress.gov/bill/${c}${nth(Number(c))}-congress/${kinds[t ?? ""] ?? t}/${n}`;
}

// ---- 7. CourtListener REST v4 (wiki.free.law, search API) ----
// Header "Authorization: Token <token>". GET /api/rest/v4/search/?type=o for
// opinions; filters go inside q (court_id, dateFiled range), as the docs
// describe. Results carry caseName, dateFiled, court, absolute_url (relative)
// and docketNumber. Limits: 5 a minute, 50 an hour, 125 a day.

export interface OpinionRow {
  caseName: string;
  dateFiled: string | null;
  court: string;
  url: string;
  docket: string;
}

export function parseOpinions(j: { results?: { caseName?: string; dateFiled?: string; court?: string; absolute_url?: string; docketNumber?: string }[] }): OpinionRow[] {
  return (j.results ?? [])
    .filter((r) => r.caseName)
    .map((r) => ({ caseName: r.caseName!, dateFiled: r.dateFiled ? r.dateFiled.slice(0, 10) : null, court: r.court ?? "", url: r.absolute_url ? `https://www.courtlistener.com${r.absolute_url}` : "https://www.courtlistener.com/", docket: r.docketNumber ?? "" }));
}

export async function fetchScotusOpinions(token: string, since: Date, opts: GetOptions): Promise<OpinionRow[]> {
  const q = `court_id:scotus AND dateFiled:[${iso(since)} TO *]`;
  const url = `https://www.courtlistener.com/api/rest/v4/search/?type=o&q=${encodeURIComponent(q)}&order_by=${encodeURIComponent("dateFiled desc")}`;
  return parseOpinions(await getJson(url, { ...opts, headers: { authorization: `Token ${token}` } }));
}

// ---- 8. YouTube Data API v3 (developers.google.com/youtube/v3/docs) ----
// key in the query. videos.list (part=snippet,statistics&id=) and
// channels.list (part=snippet,statistics&forHandle= or &id=), one quota unit
// each, 10,000 units a day. Counts come back as strings.

export interface YtStats {
  kind: "video" | "channel";
  id: string;
  title: string;
  publishedAt: string | null;
  views: number | null;
  likes: number | null;
  subscribers: number | null;
}

export function parseYouTube(kind: "video" | "channel", j: { items?: { id?: string; snippet?: { title?: string; publishedAt?: string }; statistics?: { viewCount?: string; likeCount?: string; subscriberCount?: string } }[] }): YtStats[] {
  return (j.items ?? [])
    .filter((i) => typeof i.id === "string")
    .map((i) => ({ kind, id: i.id!, title: i.snippet?.title ?? "", publishedAt: i.snippet?.publishedAt ?? null, views: num(i.statistics?.viewCount ?? null), likes: num(i.statistics?.likeCount ?? null), subscribers: num(i.statistics?.subscriberCount ?? null) }));
}

/** Video ids, channel ids and @handles named in market text (links in the rules). */
export function youTubeRefs(text: string): { videos: string[]; channels: string[]; handles: string[] } {
  const all = (re: RegExp) => [...new Set([...text.matchAll(re)].map((m) => m[1]!))];
  return {
    videos: all(/(?:youtube\.com\/(?:watch\?(?:[^\s"']*&)?v=|shorts\/|live\/)|youtu\.be\/)([\w-]{11})/g),
    channels: all(/youtube\.com\/channel\/(UC[\w-]{22})/g),
    handles: all(/youtube\.com\/@([\w.-]{3,30})/g),
  };
}

export async function fetchYtVideos(key: string, ids: string[], opts: GetOptions): Promise<YtStats[]> {
  if (ids.length === 0) return [];
  const url = `https://www.googleapis.com/youtube/v3/videos?part=snippet,statistics&id=${ids.slice(0, 50).join(",")}&key=${encodeURIComponent(key)}`;
  return parseYouTube("video", await getJson(url, opts));
}

export async function fetchYtChannel(key: string, by: { id: string } | { handle: string }, opts: GetOptions): Promise<YtStats[]> {
  const filter = "id" in by ? `id=${by.id}` : `forHandle=${encodeURIComponent(by.handle)}`;
  const url = `https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics&${filter}&key=${encodeURIComponent(key)}`;
  return parseYouTube("channel", await getJson(url, opts));
}

// ---- 9. The Odds API v4 (the-odds-api.com/liveapi/guides/v4) ----
// Key in the x-api-key header. /v4/sports is free; /v4/sports/{sport}/odds
// with regions=us&markets=h2h costs one credit. The free plan has 500 credits
// a month; x-requests-remaining and x-requests-used come back as headers.
// Sports are a paper study only (Michigan blocks sports contracts).

export const ODDS_BASE = "https://api.the-odds-api.com/v4";

export interface OddsSport {
  key: string;
  title: string;
  active: boolean;
  outrights: boolean;
}

export function parseSports(j: { key?: string; title?: string; active?: boolean; has_outrights?: boolean }[]): OddsSport[] {
  return (Array.isArray(j) ? j : []).filter((s) => s.key).map((s) => ({ key: s.key!, title: s.title ?? s.key!, active: s.active === true, outrights: s.has_outrights === true }));
}

export interface OddsGame {
  id: string;
  sport: string;
  commence: string;
  home: string;
  away: string;
  books: number;
  /** Bookmaker chance of each outcome with the margin taken out, averaged over books. */
  probs: Record<string, number>;
}

interface OddsEvent {
  id?: string;
  sport_key?: string;
  commence_time?: string;
  home_team?: string;
  away_team?: string;
  bookmakers?: { key?: string; markets?: { key?: string; outcomes?: { name?: string; price?: number }[] }[] }[];
}

/** Decimal prices to chances: 1/price, scaled so each book's outcomes add to one, then averaged across books. */
export function parseOdds(j: OddsEvent[]): OddsGame[] {
  const out: OddsGame[] = [];
  for (const e of Array.isArray(j) ? j : []) {
    if (!e.id || !e.home_team || !e.away_team) continue;
    const sums: Record<string, number> = {};
    let books = 0;
    for (const b of e.bookmakers ?? []) {
      const m = (b.markets ?? []).find((x) => x.key === "h2h");
      const oc = (m?.outcomes ?? []).filter((o) => o.name && typeof o.price === "number" && o.price > 1);
      if (oc.length < 2) continue;
      const inv = oc.map((o) => 1 / o.price!);
      const total = inv.reduce((a, b) => a + b, 0);
      oc.forEach((o, i) => (sums[o.name!] = (sums[o.name!] ?? 0) + inv[i]! / total));
      books += 1;
    }
    if (books === 0) continue;
    const probs = Object.fromEntries(Object.entries(sums).map(([k, v]) => [k, Math.round((v / books) * 1e4) / 1e4]));
    out.push({ id: e.id, sport: e.sport_key ?? "", commence: e.commence_time ?? "", home: e.home_team, away: e.away_team, books, probs });
  }
  return out;
}

export interface OddsQuota {
  remaining: number | null;
  used: number | null;
}

export async function fetchSports(key: string, opts: GetOptions): Promise<OddsSport[]> {
  return parseSports(await getJson(`${ODDS_BASE}/sports/`, { ...opts, headers: { "x-api-key": key } }));
}

export async function fetchOdds(key: string, sport: string, opts: GetOptions, quota: OddsQuota): Promise<OddsGame[]> {
  const url = `${ODDS_BASE}/sports/${encodeURIComponent(sport)}/odds/?regions=us&markets=h2h&oddsFormat=decimal&dateFormat=iso`;
  return parseOdds(
    await getJson(url, {
      ...opts,
      headers: { "x-api-key": key },
      onHeaders: (h) => {
        quota.remaining = num(h.get("x-requests-remaining"));
        quota.used = num(h.get("x-requests-used"));
      },
    }),
  );
}
