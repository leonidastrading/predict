import { logFallback } from "@/lib/health";
import { getSettings } from "@/lib/settings";
import { LIST_HEARTBEAT_MS, latestSeries, recordPass, saveCatalogue, saveSeries, saveSnapshots } from "@/lib/store";
import { refreshWatchlistAfterPass } from "@/jobs/books";
import { pause, runJob, type JobContext, type JobResult } from "@/jobs/runner";
import {
  fetchKalshiEventsPage,
  fetchKalshiSeries,
  kalshiListSnapshot,
  parseKalshiCatalogue,
  type KalshiSeries,
} from "@/venues/kalshi";
import { fetchPolyMarketsPage, parsePolyCatalogue, polyListSnapshot } from "@/venues/polyus";
import { errorText } from "@/lib/health";
import { normaliseCategory } from "@/lib/categories";

// The catalogue pass walks every open market once an hour. The same read
// gives the hourly price snapshot for every market (top of book only).
// A pass that does not finish in one run saves its cursor and resumes.

export const CYCLE_MINUTES = 55;
const KALSHI_PACE_MS = 150;
const MAX_SERIES_PER_PAGE = 25;

interface CycleState {
  cycleStartedAt?: string;
  cursor?: string | null;
  offset?: number;
  done?: boolean;
  pages?: number;
  markets?: number;
  written?: number;
  skippedSports?: number;
  [k: string]: unknown;
}

/** Start a new hourly pass if the last one finished long enough ago. */
export function nextCycle(state: CycleState, now: Date): CycleState | null {
  const started = state.cycleStartedAt ? new Date(state.cycleStartedAt).getTime() : 0;
  if (!state.done && state.cycleStartedAt) return state; // resume
  if (now.getTime() - started < CYCLE_MINUTES * 60_000) return null; // finished recently
  return { cycleStartedAt: now.toISOString(), cursor: null, offset: 0, done: false, pages: 0, markets: 0, written: 0, skippedSports: 0 };
}

export async function kalshiCatalogue(ctx: JobContext): Promise<JobResult> {
  const st = nextCycle(ctx.state as CycleState, new Date());
  if (!st) return { outcome: "skipped", processed: 0, note: "hourly pass already complete" };
  const settings = await getSettings();
  let processed = 0;
  let seriesRead = 0;
  let seriesFailed: string | null = null;
  const opts = { deadline: ctx.deadline - 2000, onRetry: ctx.onRetry };

  while (ctx.hasTime(6000)) {
    const page = await fetchKalshiEventsPage(st.cursor ?? null, opts);
    const readAt = new Date();
    const events = page.events ?? [];

    // Series give category and fee type. Read any we have not seen yet, but
    // only for events we will catalogue (an event carries its own category).
    const wanted = settings.catalogue.includeSports
      ? events
      : events.filter((e) => normaliseCategory("kalshi", e.category) !== "sports");
    const seriesIds = [...new Set(wanted.map((e) => e.series_ticker).filter(Boolean))];
    const known = await latestSeries("kalshi", seriesIds);
    let fetched = 0;
    for (const sid of seriesIds) {
      if (known.has(sid) || fetched >= MAX_SERIES_PER_PAGE || !ctx.hasTime(8000)) continue;
      try {
        const s = await fetchKalshiSeries(sid, opts);
        await saveSeries("kalshi", sid, s as unknown as Record<string, unknown>);
        known.set(sid, s as unknown as Record<string, unknown>);
        seriesRead += 1;
      } catch (e) {
        seriesFailed = `${sid}: ${errorText(e)}`;
      }
      fetched += 1;
      await pause(KALSHI_PACE_MS);
    }

    const records = [];
    const snaps = [];
    let pending = 0;
    for (const ev of events) {
      const series = (known.get(ev.series_ticker) as KalshiSeries | undefined) ?? null;
      if (!settings.catalogue.includeSports && normaliseCategory("kalshi", ev.category ?? series?.category) === "sports") {
        st.skippedSports = (st.skippedSports ?? 0) + (ev.markets?.length ?? 0);
        continue;
      }
      for (const m of ev.markets ?? []) {
        const rec = parseKalshiCatalogue(ev, m, series);
        if (rec.feeSchedule.model === "pending") pending += 1;
        records.push(rec);
        snaps.push(kalshiListSnapshot(m, readAt));
      }
    }
    if (pending) {
      await logFallback(
        "kalshi.catalogue",
        `${pending} market(s) saved with fee schedule "pending" because their series was not read yet; a later pass fills it in`,
      );
    }
    await saveCatalogue(records, settings.mi_policy);
    st.written = (st.written ?? 0) + (await saveSnapshots(snaps, { onlyIfChanged: true, heartbeatMs: LIST_HEARTBEAT_MS }));
    processed += records.length;
    st.pages = (st.pages ?? 0) + 1;
    st.markets = (st.markets ?? 0) + records.length;
    st.cursor = page.cursor || null;
    if (!page.cursor || events.length === 0) {
      st.done = true;
      await recordPass("kalshi", "list", st.cycleStartedAt!, st.markets ?? 0, st.written ?? 0);
      break;
    }
    await ctx.saveState(st);
    await pause(KALSHI_PACE_MS);
  }
  await ctx.saveState(st);
  const health: NonNullable<JobResult["health"]> = [
    { source: "kalshi.catalogue", ok: true, detail: { pages: st.pages, markets: st.markets, sportsSkippedBySetting: st.skippedSports, passDone: !!st.done } },
    { source: "kalshi.snapshots", ok: true, detail: { read: processed, changedAndWritten: st.written } },
  ];
  health.push(
    seriesFailed
      ? { source: "kalshi.series", ok: false, error: seriesFailed }
      : { source: "kalshi.series", ok: true, detail: { read: seriesRead } },
  );
  // Volumes are fresh for every Kalshi market right now: re-pick its watch list.
  if (st.done) health.push(await refreshWatchlistAfterPass("kalshi"));
  return {
    outcome: st.done ? "done" : "partial",
    processed,
    note: st.done ? `pass finished: ${st.markets} markets` : `pass continues next run (${st.markets} so far)`,
    health,
  };
}

const POLY_PAGE = 500;

export async function polyCatalogue(ctx: JobContext): Promise<JobResult> {
  const st = nextCycle(ctx.state as CycleState, new Date());
  if (!st) return { outcome: "skipped", processed: 0, note: "hourly pass already complete" };
  const settings = await getSettings();
  let processed = 0;
  const opts = { deadline: ctx.deadline - 2000, onRetry: ctx.onRetry };
  while (ctx.hasTime(6000)) {
    const page = await fetchPolyMarketsPage(st.offset ?? 0, POLY_PAGE, opts);
    const readAt = new Date();
    const all = page.markets ?? [];
    const ms = settings.catalogue.includeSports ? all : all.filter((m) => normaliseCategory("polyus", m.category) !== "sports");
    st.skippedSports = (st.skippedSports ?? 0) + (all.length - ms.length);
    await saveCatalogue(ms.map(parsePolyCatalogue), settings.mi_policy);
    st.written =
      (st.written ?? 0) +
      (await saveSnapshots(ms.map((m) => polyListSnapshot(m, readAt)), { onlyIfChanged: true, heartbeatMs: LIST_HEARTBEAT_MS }));
    processed += ms.length;
    st.pages = (st.pages ?? 0) + 1;
    st.markets = (st.markets ?? 0) + ms.length;
    st.offset = (st.offset ?? 0) + all.length;
    if (all.length < POLY_PAGE) {
      st.done = true;
      await recordPass("polyus", "list", st.cycleStartedAt!, st.markets ?? 0, st.written ?? 0);
      break;
    }
    await ctx.saveState(st);
  }
  await ctx.saveState(st);
  const health: NonNullable<JobResult["health"]> = [
    { source: "polyus.catalogue", ok: true, detail: { pages: st.pages, markets: st.markets, sportsSkippedBySetting: st.skippedSports, passDone: !!st.done } },
    { source: "polyus.snapshots", ok: true, detail: { read: processed, changedAndWritten: st.written } },
  ];
  // The pass is complete: re-pick this venue's watch list from the fresh catalogue.
  if (st.done) health.push(await refreshWatchlistAfterPass("polyus"));
  return {
    outcome: st.done ? "done" : "partial",
    processed,
    note: st.done ? `pass finished: ${st.markets} markets` : `pass continues next run (${st.markets} so far)`,
    health,
  };
}

export const runKalshiCatalogue = () =>
  runJob("kalshi.catalogue", ["kalshi.catalogue", "kalshi.snapshots"], kalshiCatalogue);
export const runPolyCatalogue = () =>
  runJob("polyus.catalogue", ["polyus.catalogue", "polyus.snapshots"], polyCatalogue);
