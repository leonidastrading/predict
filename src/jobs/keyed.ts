import { q } from "@/lib/db";
import { saveActual, saveForecast } from "@/lib/forecasts";
import { errorText } from "@/lib/health";
import { OutOfTime, type GetOptions } from "@/lib/http";
import { logLine } from "@/lib/log";
import { etDay } from "@/lib/time";
import { loadState, runJob, type HealthReport, type JobContext, type JobResult } from "@/jobs/runner";
import { CROWD_RULES, loadWatchedForCrowds, matchCrowd } from "@/jobs/crowds";
import { fetchFredLatest } from "@/sources/apis";
import type { StationInfo } from "@/sources/nws";
import {
  BEA_PAGE,
  FUEL_SERIES,
  KEY_NAMES,
  MARTS_PAGE,
  billPage,
  fetchBeaGdp,
  fetchBills,
  fetchCdoDaily,
  fetchMarts,
  fetchMetaculus,
  fetchOdds,
  fetchScotusOpinions,
  fetchSports,
  fetchYtChannel,
  fetchYtVideos,
  findCdoStation,
  keyFor,
  retailChanges,
  scrubKeys,
  youTubeRefs,
  type KeyedService,
  type OddsQuota,
  type YtStats,
} from "@/sources/keyed";

// The nine keyed sources, each read on its own schedule and each with its own
// line on Source Health. All are logged only: none makes a call yet. A service
// whose key is missing says which variable to set; a failed read is retried
// after an hour instead of waiting a full interval.

export const KEYED_RULES = {
  everyHours: { metaculus: 6, bea: 6, census: 6, eia: 6, noaa: 6, congress: 6, courtlistener: 12, youtube: 6, odds: 24 } satisfies Record<KeyedService, number>,
  /** Just under an hour, so the hourly run after a failure always retries. */
  retryFailedAfterHours: 0.9,
  noaaDays: 10,
  /** The Odds API: at most this many sports a day (one credit each), and stop when fewer credits than this remain. */
  oddsMaxSports: 3,
  oddsKeepCredits: 50,
  oddsSports: ["americanfootball_nfl", "basketball_nba", "icehockey_nhl", "baseball_mlb", "americanfootball_ncaaf", "basketball_ncaab", "soccer_usa_mls"],
} as const;

export const KEYED_ORDER: KeyedService[] = ["bea", "census", "eia", "noaa", "metaculus", "congress", "courtlistener", "youtube", "odds"];
export const healthSourceOf = (s: KeyedService) => `keyed.${s}`;

interface ServiceState {
  lastTriedAt?: number;
  lastOkAt?: number;
  failed?: boolean;
  /** Its last run was cut off by the job's time budget. */
  cutOff?: boolean;
}
interface KeyedState {
  services?: Partial<Record<KeyedService, ServiceState>>;
  /** Weather station (e.g. KNYC) to its NOAA daily-summary station, or none found. */
  noaaStations?: Record<string, { cdoId: string | null; name?: string; checkedAt: number }>;
  /** Market texts searched for YouTube links: up to which version id, and the versions that mention it. */
  youtubeTexts?: { through: number; versions: number[]; last?: number };
}

interface Outcome {
  read: number;
  fresh: number;
  detail: Record<string, unknown>;
}

type Run = (key: string, opts: GetOptions, ctx: JobContext, state: KeyedState) => Promise<Outcome>;

/**
 * Longest-waiting first, but a service that ran out of time last run goes
 * after all others: it ends the run when it is cut off again, so anywhere
 * else it would keep the others from their turn.
 */
export function runOrder(services: NonNullable<KeyedState["services"]>): KeyedService[] {
  const last = (s: KeyedService) => (services[s]?.cutOff ? Infinity : (services[s]?.lastTriedAt ?? 0));
  return [...KEYED_ORDER].sort((a, b) => (last(a) === last(b) ? 0 : last(a) - last(b)));
}

export function isDue(s: ServiceState | undefined, everyHours: number, now: number): boolean {
  if (!s?.lastTriedAt) return true;
  const wait = (s.failed ? KEYED_RULES.retryFailedAfterHours : everyHours) * 3600_000;
  return now - s.lastTriedAt >= wait;
}

const runBea: Run = async (key, opts) => {
  const rows = await fetchBeaGdp(key, opts);
  if (rows.length === 0) throw new Error("BEA answered but table T10101 line 1 had no quarters");
  let fresh = 0;
  for (const r of rows) {
    const s = await saveActual({
      source: "bea.nipa",
      subject: `us.gdp.saar:${r.quarter}`,
      value: r.value,
      unit: "real GDP, percent change at an annual rate (BEA's current estimate)",
      detail: { table: "T10101", line: r.line },
      url: BEA_PAGE,
      sourceTime: null,
    });
    if (s.isNew) fresh += 1;
  }
  const last = rows[rows.length - 1]!;
  return { read: rows.length, fresh, detail: { latest: `${last.quarter}: ${last.value}%` } };
};

const runCensus: Run = async (key, opts) => {
  const rows = await fetchMarts(key, opts);
  const categories = [...new Set(rows.map((r) => r.category))].sort();
  const dataTypes = [...new Set(rows.map((r) => r.dataType))].sort();
  const ch = retailChanges(rows);
  if (ch.length === 0) throw new Error(`no seasonally adjusted total (44X72, SM) in the reply; categories seen: ${categories.slice(0, 30).join(", ")}; data types: ${dataTypes.join(", ")}`);
  let fresh = 0;
  for (const c of ch) {
    if (c.pch === null) continue;
    const s = await saveActual({
      source: "census.marts",
      subject: `us.retail.total:pch:${c.month}`,
      value: c.pch,
      unit: "retail and food services sales, percent change over the month, seasonally adjusted (advance or revised, as published)",
      detail: { level: c.level, levelUnit: "millions of dollars", category: "44X72", published: c.published, fromLevels: c.fromLevels, figure: c.published !== null ? "Census's published percent change (MPCSM)" : "worked out from the sales levels (SM)" },
      url: MARTS_PAGE,
      sourceTime: null,
    });
    if (s.isNew) fresh += 1;
  }
  const last = ch[ch.length - 1]!;
  return { read: ch.length, fresh, detail: { latest: `${last.month}: ${last.pch ?? "first month"}%`, categories: categories.length, dataTypes } };
};

/** Enough days to fill the two weeks in December 2026 when these prices went unread. */
const FUEL_ROWS = 30;

const runFuel: Run = async (_key, opts) => {
  let read = 0;
  let fresh = 0;
  const latest: Record<string, string> = {};
  for (const which of ["gasoline", "wti"] as const) {
    const s = FUEL_SERIES[which];
    // FRED marks a holiday with no value.
    const rows = (await fetchFredLatest(s.id, opts, FUEL_ROWS)).filter((r): r is typeof r & { value: number } => r.value !== null);
    if (rows.length === 0) throw new Error(`FRED ${s.id}: no values`);
    for (const r of rows) {
      const x = await saveActual({
        source: `fred.${which}`,
        subject: `${s.subject}:${r.date}`,
        value: r.value,
        unit: s.unit,
        detail: { series: s.id, publisher: "EIA" },
        url: `https://fred.stlouisfed.org/series/${s.id}`,
        sourceTime: new Date(`${r.date}T12:00:00Z`),
      });
      if (x.isNew) fresh += 1;
      read += 1;
    }
    latest[which] = `${rows[0]!.date}: ${rows[0]!.value} ${s.unit}`;
  }
  return { read, fresh, detail: { from: "FRED", latest } };
};

const runNoaa: Run = async (key, opts, ctx, state) => {
  const weather = await loadState("data.weather");
  const stations = (weather.stations ?? {}) as Record<string, { info?: StationInfo }>;
  const map = (state.noaaStations ??= {});
  let read = 0;
  let fresh = 0;
  let agree = 0;
  const differ: { subject: string; noaa: number; nws: number }[] = [];
  const missing: string[] = [];
  for (const [id, st] of Object.entries(stations)) {
    if (!ctx.hasTime(8000)) break;
    if (!st.info) continue;
    let m = map[id];
    if (!m || (m.cdoId === null && Date.now() - m.checkedAt > 7 * 86_400_000)) {
      const found = await findCdoStation(key, st.info.lat, st.info.lon, opts);
      m = map[id] = { cdoId: found?.id ?? null, name: found?.name, checkedAt: Date.now() };
    }
    if (!m.cdoId) {
      missing.push(id);
      continue;
    }
    const rows = await fetchCdoDaily(key, m.cdoId, KEYED_RULES.noaaDays, opts);
    for (const r of rows) {
      const subject = `wx.${r.kind}:${id}:${r.day}`;
      const s = await saveActual({
        source: "noaa.ghcnd",
        subject,
        value: r.value,
        unit: "degrees Fahrenheit (NOAA daily summary)",
        detail: { station: m.cdoId, stationName: m.name, attributes: r.attributes },
        url: `https://www.ncei.noaa.gov/cdo-web/datasets/GHCND/stations/${m.cdoId}/detail`,
        sourceTime: null,
      });
      read += 1;
      if (s.isNew) fresh += 1;
      // A cross-check against the Weather Service's daily climate report for the same day.
      const cli = await q<{ value: string }>(`SELECT value::text FROM actuals WHERE source = 'nws.cli' AND subject = $1 ORDER BY id DESC LIMIT 1`, [subject]);
      if (cli[0]) {
        const nws = Number(cli[0].value);
        if (Math.abs(nws - r.value) < 0.5) agree += 1;
        else differ.push({ subject, noaa: r.value, nws });
      }
    }
  }
  if (Object.keys(stations).length > 0 && read === 0 && missing.length === Object.keys(stations).length) throw new Error(`no NOAA daily-summary station found near any of ${missing.length} weather station(s)`);
  return { read, fresh, detail: { stations: Object.keys(stations).length, matched: Object.values(map).filter((x) => x.cdoId).length, noStationFound: missing, agreeWithClimateReport: agree, differFromClimateReport: differ.length, sampleDifferences: differ.slice(0, 5) } };
};

const runMetaculus: Run = async (key, opts) => {
  const qs = await fetchMetaculus(key, opts);
  const withP = qs.filter((x) => x.p !== null);
  const { docs, mids } = await loadWatchedForCrowds();
  let logged = 0;
  const flags: { market: string; crowd: string; crowdP: number; mid: number }[] = [];
  const crowdQs = withP.map((x) => ({ id: x.id, text: x.text, p: x.p!, url: x.url }));
  for (const [market, m] of matchCrowd(docs, crowdQs, CROWD_RULES.minScore)) {
    const mid = mids.get(market) ?? null;
    await saveForecast({
      source: "crowd.metaculus",
      subject: market,
      value: Math.round(m.q.p * 1e4) / 1e4,
      unit: "the other forecaster's chance of YES (text match, not checked)",
      detail: { question: m.q.text, questionId: m.q.id, matchScore: Math.round(m.score * 1000) / 1000, marketMid: mid },
      url: m.q.url,
      sourceTime: null,
    });
    logged += 1;
    if (mid !== null && Math.abs(m.q.p - mid) >= CROWD_RULES.flagAt) flags.push({ market, crowd: m.q.text.slice(0, 80), crowdP: m.q.p, mid });
  }
  const note =
    qs.length > 0 && withP.length === 0
      ? "Metaculus answered, but shows no community forecast to this account (its docs say ordinary accounts see it only on bot-testing questions)"
      : undefined;
  return { read: qs.length, fresh: logged, detail: { questions: qs.length, withCommunityForecast: withP.length, matched: logged, disagreements: flags.slice(0, 5), note } };
};

const runCongress: Run = async (key, opts) => {
  const now = new Date();
  const all = await fetchBills(key, now, opts);
  const since = iso(new Date(now.getTime() - 3 * 86_400_000));
  const recent = all.filter((b) => b.actionDate !== null && b.actionDate >= since);
  const newest = all.map((b) => b.actionDate ?? "").sort().pop() || null;
  const s = await saveForecast({
    source: "congress.bills",
    subject: `acted:${etDay()}`,
    value: recent.length,
    unit: "bills of this Congress with an action in the last three days (among the 250 most recent)",
    detail: { bills: recent.slice(0, 80).map((b) => ({ ...b, page: billPage(b.id) })) },
    url: "https://www.congress.gov/",
    sourceTime: null,
  });
  return { read: all.length, fresh: s.isNew ? 1 : 0, detail: { actedLast3Days: recent.length, newestAction: newest, sample: recent.slice(0, 3).map((b) => `${b.id}: ${b.action.slice(0, 80)}`) } };
};

const iso = (d: Date) => d.toISOString().slice(0, 10);

const runCourts: Run = async (key, opts) => {
  const since = new Date(Date.now() - 30 * 86_400_000);
  const ops = await fetchScotusOpinions(key, since, opts);
  const s = await saveForecast({
    source: "courtlistener.scotus",
    subject: `opinions:${etDay()}`,
    value: ops.length,
    unit: "Supreme Court opinions filed in the last 30 days",
    detail: { opinions: ops.slice(0, 20) },
    url: "https://www.courtlistener.com/?type=o&court=scotus",
    sourceTime: null,
  });
  return { read: ops.length, fresh: s.isNew ? 1 : 0, detail: { latest: ops[0] ? `${ops[0].dateFiled}: ${ops[0].caseName}` : "none in 30 days" } };
};

/** How many market texts are searched per statement. */
const YT_BATCH = 20_000;

/**
 * Open markets whose rules mention YouTube. Each market text is searched once:
 * the job's state keeps how far the search has come and which texts matched,
 * saved after every batch. (Searching every open market each time took longer
 * than the job's time budget, so it was cut off and began again every hour.)
 */
export async function youTubeMarkets(ctx: Pick<JobContext, "hasTime" | "saveState">, state: KeyedState, batch = YT_BATCH): Promise<{ venue: string; market_id: string; text: string }[]> {
  const seen = (state.youtubeTexts ??= { through: 0, versions: [] });
  // Texts written in the last minutes are left for next time: an older one may still be on its way in.
  const [top] = await q<{ id: string }>("SELECT id FROM market_versions WHERE first_seen_at < now() - interval '10 minutes' ORDER BY id DESC LIMIT 1");
  const last = Number(top?.id ?? 0);
  seen.last = last;
  while (seen.through < last) {
    if (!ctx.hasTime(15_000)) throw new OutOfTime();
    const to = Math.min(last, seen.through + batch);
    const hit = await q<{ id: string }>(
      `SELECT id FROM market_versions v WHERE id > $1 AND id <= $2
         AND concat_ws(' ', v.rules_primary, v.rules_secondary, v.settlement_sources::text) ILIKE '%youtu%' ORDER BY id`,
      [seen.through, to],
    );
    seen.versions.push(...hit.map((h) => Number(h.id)));
    seen.through = to;
    await ctx.saveState(state as Record<string, unknown>);
  }
  // A text a market no longer uses is dropped; a changed text is a new one.
  const current = await q<{ venue: string; market_id: string; id: string; resolved: boolean; text: string }>(
    `SELECT m.venue, m.market_id, v.id, m.resolved, concat_ws(' ', v.title, v.rules_primary, v.rules_secondary, v.settlement_sources::text) AS text
     FROM market_versions v JOIN markets m ON m.venue = v.venue AND m.market_id = v.market_id AND m.latest_version_id = v.id
     WHERE v.id = ANY($1::bigint[]) ORDER BY v.id`,
    [seen.versions],
  );
  seen.versions = current.map((r) => Number(r.id));
  return current.filter((r) => !r.resolved).slice(-300).map(({ venue, market_id, text }) => ({ venue, market_id, text }));
}

const runYouTube: Run = async (key, opts, ctx, state) => {
  const rows = await youTubeMarkets(ctx, state);
  const marketsFor = new Map<string, string[]>();
  const videos = new Set<string>();
  const channels = new Set<string>();
  const handles = new Set<string>();
  for (const r of rows) {
    const refs = youTubeRefs(r.text);
    for (const [set, list, kind] of [[videos, refs.videos, "video"], [channels, refs.channels, "channel"], [handles, refs.handles, "handle"]] as const) {
      for (const x of list) {
        set.add(x);
        const k = `${kind}:${x}`;
        marketsFor.set(k, [...(marketsFor.get(k) ?? []), `${r.venue}:${r.market_id}`]);
      }
    }
  }
  const stats: YtStats[] = [];
  stats.push(...(await fetchYtVideos(key, [...videos], opts)));
  for (const c of [...channels].slice(0, 10)) stats.push(...(await fetchYtChannel(key, { id: c }, opts)));
  for (const h of [...handles].slice(0, 10)) stats.push(...(await fetchYtChannel(key, { handle: h }, opts)));
  let keyCheck: string | undefined;
  if (rows.length === 0) {
    // No open market names a video or channel: one call (one quota unit) shows the key works.
    const c = await fetchYtChannel(key, { handle: "@YouTube" }, opts);
    keyCheck = c[0] ? `key works (read the ${c[0].title} channel)` : "key accepted but the test channel came back empty";
  }
  let fresh = 0;
  for (const s of stats) {
    const x = await saveForecast({
      source: "youtube.stats",
      subject: `yt.${s.kind}:${s.id}`,
      value: s.views,
      unit: "views so far",
      detail: { title: s.title, publishedAt: s.publishedAt, likes: s.likes, subscribers: s.subscribers, markets: marketsFor.get(`${s.kind}:${s.id}`) ?? [] },
      url: s.kind === "video" ? `https://www.youtube.com/watch?v=${s.id}` : `https://www.youtube.com/channel/${s.id}`,
      sourceTime: null,
    });
    if (x.isNew) fresh += 1;
  }
  return { read: stats.length, fresh, detail: { marketsMentioningYouTube: rows.length, videos: videos.size, channels: channels.size + handles.size, keyCheck } };
};

const runOdds: Run = async (key, opts) => {
  const sports = await fetchSports(key, opts);
  const active = new Set(sports.filter((s) => s.active).map((s) => s.key));
  const picks = KEYED_RULES.oddsSports.filter((s) => active.has(s)).slice(0, KEYED_RULES.oddsMaxSports);
  const quota: OddsQuota = { remaining: null, used: null };
  let read = 0;
  let fresh = 0;
  const bySport: Record<string, number> = {};
  for (const sport of picks) {
    if (quota.remaining !== null && quota.remaining < KEYED_RULES.oddsKeepCredits) break;
    const games = await fetchOdds(key, sport, opts, quota);
    bySport[sport] = games.length;
    for (const g of games) {
      const x = await saveForecast({
        source: "odds.consensus",
        subject: `${g.sport}:${g.id}`,
        value: g.probs[g.home] ?? null,
        unit: "sportsbooks' chance the home team wins, margin removed, averaged over US books (paper study only)",
        detail: { home: g.home, away: g.away, commence: g.commence, books: g.books, probs: g.probs },
        url: "https://the-odds-api.com/",
        sourceTime: null,
      });
      read += 1;
      if (x.isNew) fresh += 1;
    }
  }
  return { read, fresh, detail: { sportsInSeason: picks, games: bySport, creditsRemaining: quota.remaining, creditsUsed: quota.used } };
};

const RUNS: Record<KeyedService, Run> = {
  bea: runBea,
  census: runCensus,
  eia: runFuel,
  noaa: runNoaa,
  metaculus: runMetaculus,
  congress: runCongress,
  courtlistener: runCourts,
  youtube: runYouTube,
  odds: runOdds,
};

export async function keyedJob(ctx: JobContext): Promise<JobResult> {
  const state = ctx.state as KeyedState;
  const services = (state.services ??= {});
  const now = Date.now();
  const health: HealthReport[] = [];
  const summary: Record<string, unknown> = {};
  let processed = 0;
  let cutOff: KeyedService | null = null;
  const order = runOrder(services);
  for (const svc of order) {
    if (!ctx.hasTime(10_000)) break;
    const st = (services[svc] ??= {});
    if (!isDue(st, KEYED_RULES.everyHours[svc], now)) continue;
    st.lastTriedAt = Date.now();
    const key = keyFor(svc);
    if (!key) {
      st.failed = true;
      health.push({ source: healthSourceOf(svc), ok: false, error: `${KEY_NAMES[svc]} is not set in Vercel` });
      summary[svc] = "no key";
      continue;
    }
    try {
      const out = await RUNS[svc](key, { deadline: ctx.deadline - 3000, onRetry: ctx.onRetry, retries: 1 }, ctx, state);
      st.failed = false;
      st.cutOff = false;
      st.lastOkAt = Date.now();
      processed += out.read;
      health.push({ source: healthSourceOf(svc), ok: true, detail: { read: out.read, newOrChanged: out.fresh, ...out.detail } });
      summary[svc] = { read: out.read, new: out.fresh, ...out.detail };
    } catch (e) {
      if (e instanceof OutOfTime) {
        st.lastTriedAt = undefined; // not a failure: try again next run
        cutOff = svc;
        st.cutOff = true;
        const yt = state.youtubeTexts;
        summary[svc] = svc === "youtube" && yt?.last && yt.through < yt.last ? `out of time: searched market texts up to ${yt.through} of ${yt.last}, continues next run` : "out of time: continues next run";
        break;
      }
      st.failed = true;
      const msg = scrubKeys(errorText(e));
      health.push({ source: healthSourceOf(svc), ok: false, error: msg });
      summary[svc] = { error: msg.slice(0, 300) };
    }
    await ctx.saveState(state as Record<string, unknown>);
  }
  await ctx.saveState(state as Record<string, unknown>);
  logLine({ keyed: summary });
  const tried = Object.keys(summary).filter((s) => s !== cutOff);
  const failed = health.filter((h) => !h.ok).length;
  return {
    outcome: cutOff ? "partial" : tried.length ? "done" : "skipped",
    processed,
    note:
      [tried.length ? `${tried.length} keyed source(s) read (${tried.join(", ")}), ${failed} failed` : "", cutOff ? `${cutOff} ${String(summary[cutOff])}` : ""].filter(Boolean).join("; ") ||
      "nothing due",
    health,
  };
}

export const runKeyed = () => runJob("keyed.sources", KEYED_ORDER.map(healthSourceOf), keyedJob, 50_000);
