import { etDay, etHour } from "@/lib/time";
import { runJob, type JobContext, type JobResult } from "@/jobs/runner";
import { baselineUniverse, callBaselines, drawSample } from "@/desks/base/desk";
import { BASE_RULES } from "@/desks/base/rules";
import type { Target } from "@/desks/single";

// The baselines' job. Once a day it draws the sample, saves it, and logs the
// three baselines' calls on it. A run that stops early carries on from the
// saved sample next time, so the day's sample is never drawn twice.

interface BaseState {
  day?: string;
  sample?: Target[];
  next?: number;
  universe?: number;
}

export async function baselinesJob(ctx: JobContext): Promise<JobResult> {
  const state = ctx.state as BaseState;
  const today = etDay();
  const ok = (note: string, detail: Record<string, unknown> = {}): JobResult => ({
    outcome: "done", processed: 0, note, health: [{ source: "base.desks", ok: true, detail: { ...detail, state: note } }],
  });
  if (state.day !== today) {
    if (etHour() < BASE_RULES.afterHourET) return ok(`waiting for ${BASE_RULES.afterHourET}:00 ET to draw today's sample`);
    const universe = await baselineUniverse();
    const sample = drawSample(today, universe);
    await ctx.saveState({ day: today, sample, next: 0, universe: universe.length });
  }
  const s = ctx.state as BaseState;
  const sample = s.sample ?? [];
  const next = s.next ?? 0;
  if (next >= sample.length) return ok(`today's sample is done (${sample.length} market(s) from ${s.universe ?? 0})`, { sampled: sample.length, universe: s.universe ?? 0 });

  const opts = { deadline: ctx.deadline - 2000, onRetry: ctx.onRetry };
  const items = sample.slice(next).map((target, i) => ({ target, rank: next + i + 1 }));
  const r = await callBaselines({ day: today, size: sample.length, universe: s.universe ?? 0 }, items, opts, () => ctx.hasTime(6000));
  await ctx.saveState({ ...s, next: next + r.handled });
  const left = sample.length - (next + r.handled);
  const written = Object.values(r.calls).reduce((a, b) => a + b, 0);
  const detail = { sampled: sample.length, universe: s.universe ?? 0, callsWritten: r.calls, noCallBecause: r.noCall, errors: r.errors.length, sampleErrors: r.errors.slice(0, 3) };
  const allFailed = r.handled > 0 && written === 0 && r.errors.length > 0;
  return {
    outcome: left > 0 ? "partial" : "done",
    processed: written,
    note: `${r.handled} sampled market(s) handled, ${written} baseline call(s) written${left > 0 ? `, ${left} left for the next run` : ""}`,
    health: [allFailed ? { source: "base.desks", ok: false, error: r.errors.slice(0, 3).join(" | "), detail } : { source: "base.desks", ok: true, detail }],
  };
}

export const runBaselines = () => runJob("base.desks", ["base.desks"], baselinesJob);
