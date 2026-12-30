import { runJob, type JobContext, type JobResult } from "@/jobs/runner";
import { groupCapUsd, spentOn } from "@/lib/ai";
import { logLine } from "@/lib/log";
import { getSettings } from "@/lib/settings";
import { etDay, etHour } from "@/lib/time";
import { bookKey } from "@/desks/single";
import { askWave, drawOdds, oddsLoggedOn, oddsUniverse, type OddsCandidate } from "@/desks/odds/desk";
import { ODDS_RULES } from "@/desks/odds/rules";
import { loadOdds, summarizeOdds } from "@/desks/odds/score";

// The AI odds log's job, hourly. Once a day it draws the markets and saves the
// draw; each run asks about the next few until the day's number is reached or
// its share of the AI cap is used. It writes to ai_odds only: never a call.

export const ODDS_JOB = "odds.log";
/** Room for one wave with searches, saved well before the 300-second function limit. */
export const ODDS_BUDGET_MS = 230_000;
const WAVE_MS = ODDS_RULES.ai.timeoutMs + 25_000;

interface OddsState {
  day?: string;
  draw?: OddsCandidate[];
  universe?: number;
  handled?: string[];
}

export async function oddsJob(ctx: JobContext): Promise<JobResult> {
  const today = etDay();
  const opts = { deadline: ctx.deadline - 2000, onRetry: ctx.onRetry };
  const settings = await getSettings();
  const cap = Math.round(groupCapUsd("odds", settings.ai) * 100) / 100;
  const done = async (note: string, processed = 0, extra: Record<string, unknown> = {}, error?: string): Promise<JobResult> => {
    const s = summarizeOdds(await loadOdds());
    logLine({ aiOddsSummary: { version: s.version, logged: s.total, waitingToClose: s.waitingToClose, waitingForResult: s.waitingForResult, all: s.all, verdict: s.verdict, costUsd: Math.round(s.costUsd * 100) / 100 } });
    const detail = { state: note, loggedInAll: s.total, scored: s.all.scored, spentTodayUsd: Math.round((await spentOn(today, "odds.")) * 100) / 100, shareOfCapUsd: cap, ...extra };
    return { outcome: "done", processed, note, health: [error ? { source: ODDS_JOB, ok: false, error, detail } : { source: ODDS_JOB, ok: true, detail }] };
  };

  if (cap <= 0) return done("switched off: its share of the AI cap is 0 in Settings");

  let state = ctx.state as OddsState;
  if (state.day !== today) {
    if (etHour() < ODDS_RULES.afterHourET) return done(`waiting for ${ODDS_RULES.afterHourET}:00 ET to draw today's markets`);
    const universe = await oddsUniverse();
    state = { day: today, draw: drawOdds(today, universe), universe: universe.length, handled: [] };
    await ctx.saveState(state as Record<string, unknown>);
  }

  const handled = new Set(state.handled ?? []);
  const skipped: Record<string, number> = {};
  const errors: string[] = [];
  let before = await oddsLoggedOn(today);
  let logged = 0;
  let cost = 0;
  let searches = 0;
  let stopped: string | null = null;
  let broken: string | null = null;
  const left = () => (state.draw ?? []).filter((t) => !handled.has(bookKey(t)));

  while (before + logged < ODDS_RULES.perDay && left().length > 0 && ctx.hasTime(WAVE_MS)) {
    // Only as many side by side as the money left can set aside for, so the cap is met only when it is really used up.
    const fits = Math.floor((cap - (await spentOn(today, "odds."))) / ODDS_RULES.ai.reserveUsd + 1e-9);
    const wave = left().slice(0, Math.min(ODDS_RULES.waveSize, ODDS_RULES.perDay - before - logged, Math.max(1, fits)));
    const r = await askWave(wave, opts, () => ctx.hasTime(6000));
    r.handled.forEach((k) => handled.add(k));
    logged += r.logged;
    cost += r.costUsd;
    searches += r.searches;
    errors.push(...r.errors);
    for (const [k, n] of Object.entries(r.skipped)) skipped[k] = (skipped[k] ?? 0) + n;
    state = { ...state, handled: [...handled] };
    await ctx.saveState(state as Record<string, unknown>);
    if (r.stopped) {
      stopped = r.stopped.message;
      if (r.stopped.kind !== "cap reached") broken = r.stopped.message;
      break;
    }
    // A wave that got only errors points at the service, not the markets: stop, and say so.
    if (r.logged === 0 && r.errors.length > 0) {
      broken = r.errors.slice(0, 3).join(" | ");
      break;
    }
  }
  before += logged;
  const extra = { drawn: state.draw?.length ?? 0, universe: state.universe ?? 0, loggedToday: before, loggedThisRun: logged, searchesThisRun: searches, costThisRunUsd: Math.round(cost * 1e4) / 1e4, skipped, errors: errors.length, sampleErrors: errors.slice(0, 3) };
  const note = `${before} of ${ODDS_RULES.perDay} forecast(s) logged today, ${logged} in this run, from ${state.draw?.length ?? 0} market(s) drawn out of ${state.universe ?? 0}${stopped ? `; ${stopped}` : ""}`;
  return done(note, logged, extra, broken ?? undefined);
}

export const runOdds = () => runJob(ODDS_JOB, [ODDS_JOB], oddsJob, ODDS_BUDGET_MS);
