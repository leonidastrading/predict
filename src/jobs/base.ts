import { etDay, etHour } from "@/lib/time";
import { runJob, type JobContext, type JobResult } from "@/jobs/runner";
import { baselineUniverse, callBaselines, callMatchedRandom, drawSample, type BaselineOutcome } from "@/desks/base/desk";
import { BASE_RULES } from "@/desks/base/rules";
import type { Target } from "@/desks/single";

// The baselines' job. Every run, the random pick looks for our own recent
// calls that have no matched random call yet. Once a day it also draws the
// sample, saves it, and logs "always the market" and the long-shot fade on
// it. A run that stops early carries on from the saved sample next time, so
// the day's sample is never drawn twice.

interface BaseState {
  day?: string;
  sample?: Target[];
  next?: number;
  universe?: number;
}

const written = (r: BaselineOutcome) => Object.values(r.calls).reduce((a, b) => a + b, 0);

export async function baselinesJob(ctx: JobContext): Promise<JobResult> {
  const opts = { deadline: ctx.deadline - 2000, onRetry: ctx.onRetry };
  const hasTime = () => ctx.hasTime(6000);

  // 1. The random pick, matched to our own calls.
  const m = await callMatchedRandom(opts, hasTime);
  const matchNote = m.handled ? `random pick: ${m.handled} of our call(s) to match, ${written(m)} matched` : "random pick: none of our calls waiting for a match";
  const matchDetail = { ourCallsToMatch: m.handled, randomCallsWritten: written(m), noMatchBecause: m.noCall, errors: m.errors.length, sampleErrors: m.errors.slice(0, 3) };

  // 2. The daily sample for "always the market" and the long-shot fade.
  const state = ctx.state as BaseState;
  const today = etDay();
  const done = (note: string, detail: Record<string, unknown> = {}): JobResult => ({
    outcome: "done",
    processed: written(m),
    note: `${note}; ${matchNote}`,
    health: [{ source: "base.desks", ok: true, detail: { ...detail, state: note, matched: matchDetail } }],
  });
  if (state.day !== today) {
    if (etHour() < BASE_RULES.afterHourET) return done(`waiting for ${BASE_RULES.afterHourET}:00 ET to draw today's sample`);
    const universe = await baselineUniverse();
    const sample = drawSample(today, universe);
    await ctx.saveState({ day: today, sample, next: 0, universe: universe.length });
  }
  const s = ctx.state as BaseState;
  const sample = s.sample ?? [];
  const next = s.next ?? 0;
  if (next >= sample.length) return done(`today's sample is done (${sample.length} market(s) from ${s.universe ?? 0})`, { sampled: sample.length, universe: s.universe ?? 0 });

  const items = sample.slice(next).map((target, i) => ({ target, rank: next + i + 1 }));
  const r = await callBaselines({ day: today, size: sample.length, universe: s.universe ?? 0 }, items, opts, hasTime);
  await ctx.saveState({ ...s, next: next + r.handled });
  const left = sample.length - (next + r.handled);
  const w = written(r);
  const detail = { sampled: sample.length, universe: s.universe ?? 0, callsWritten: r.calls, noCallBecause: r.noCall, errors: r.errors.length, sampleErrors: r.errors.slice(0, 3), matched: matchDetail };
  const allFailed = r.handled > 0 && w === 0 && r.errors.length > 0;
  return {
    outcome: left > 0 ? "partial" : "done",
    processed: w + written(m),
    note: `${r.handled} sampled market(s) handled, ${w} baseline call(s) written${left > 0 ? `, ${left} left for the next run` : ""}; ${matchNote}`,
    health: [allFailed ? { source: "base.desks", ok: false, error: r.errors.slice(0, 3).join(" | "), detail } : { source: "base.desks", ok: true, detail }],
  };
}

export const runBaselines = () => runJob("base.desks", ["base.desks"], baselinesJob);
