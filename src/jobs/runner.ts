import { q } from "@/lib/db";
import { errorText, reportFailure, reportOk } from "@/lib/health";
import { OutOfTime } from "@/lib/http";

// Every job gets a time budget well under the function limit. Work that does
// not fit is left in the job's saved state (a cursor or queue) and the next
// run carries on from there. Nothing is dropped.

export const DEFAULT_BUDGET_MS = 40_000;

export interface JobContext {
  job: string;
  deadline: number;
  timeLeft(): number;
  hasTime(minMs?: number): boolean;
  state: Record<string, unknown>;
  saveState(next: Record<string, unknown>): Promise<void>;
  retries: number;
  onRetry: () => void;
}

export interface JobResult {
  outcome: "done" | "partial" | "skipped";
  processed: number;
  note?: string;
  /** Per-source health reports, so one job can report several readers. */
  health?: { source: string; ok: boolean; error?: unknown; detail?: Record<string, unknown> }[];
}

export async function loadState(job: string): Promise<Record<string, unknown>> {
  const rows = await q<{ state: Record<string, unknown> }>("SELECT state FROM job_state WHERE job = $1", [job]);
  return rows[0]?.state ?? {};
}

export async function saveState(job: string, state: Record<string, unknown>): Promise<void> {
  await q(
    `INSERT INTO job_state (job, state, updated_at) VALUES ($1, $2, now())
     ON CONFLICT (job) DO UPDATE SET state = EXCLUDED.state, updated_at = now()`,
    [job, JSON.stringify(state)],
  );
}

export async function runJob(
  job: string,
  /** Health sources this job feeds; all are marked failing if the job crashes. */
  sources: string[],
  fn: (ctx: JobContext) => Promise<JobResult>,
  budgetMs = DEFAULT_BUDGET_MS,
): Promise<JobResult & { job: string; ms: number }> {
  const started = new Date();
  const deadline = started.getTime() + budgetMs;
  const state = await loadState(job);
  const ctx: JobContext = {
    job,
    deadline,
    timeLeft: () => deadline - Date.now(),
    hasTime: (minMs = 3000) => deadline - Date.now() > minMs,
    state,
    saveState: async (next) => {
      ctx.state = next;
      await saveState(job, next);
    },
    retries: 0,
    onRetry: () => {
      ctx.retries += 1;
    },
  };
  let result: JobResult;
  let failed: unknown = null;
  try {
    result = await fn(ctx);
  } catch (e) {
    if (e instanceof OutOfTime) {
      result = { outcome: "partial", processed: 0, note: "stopped at the time budget; will continue next run" };
    } else {
      failed = e;
      result = { outcome: "partial", processed: 0 };
    }
  }
  const finished = new Date();
  const outcome = failed ? "failed" : result.outcome;
  const note = failed ? errorText(failed) : [result.note, ctx.retries ? `${ctx.retries} retries` : ""].filter(Boolean).join("; ");
  await q(
    "INSERT INTO job_runs (job, started_at, finished_at, outcome, processed, note) VALUES ($1,$2,$3,$4,$5,$6)",
    [job, started, finished, outcome, result.processed, note || null],
  );
  if (failed) {
    for (const s of sources.length ? sources : [job]) await reportFailure(s, failed);
  } else {
    for (const h of result.health ?? []) {
      if (h.ok) await reportOk(h.source, h.detail);
      else await reportFailure(h.source, h.error ?? "failed", h.detail);
    }
  }
  return { ...result, outcome: failed ? "partial" : result.outcome, job, ms: finished.getTime() - started.getTime(), note };
}

export const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
