import { q } from "@/lib/db";
import { errorText, logInfo, reportFailure, reportOk } from "@/lib/health";
import { OutOfTime } from "@/lib/http";

// Every job gets a time budget well under the function limit. Work that does
// not fit is left in the job's saved state (a cursor or queue) and the next
// run carries on from there. Nothing is dropped.
//
// Each job also holds a lease while it runs, so two runs of the same job can
// never overlap (a schedule delivered twice, or a manual run on top of a
// scheduled one). The record is append-only, so a double write could never be
// taken back. The lease is cleared when the run ends and expires on its own
// if a run dies.

export const DEFAULT_BUDGET_MS = 40_000;
/** How long past its budget a run's lease stays valid (covers the hard function limit). */
export const LEASE_SLACK_MS = 25_000;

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

export interface HealthReport {
  source: string;
  ok: boolean;
  error?: unknown;
  detail?: Record<string, unknown>;
}

export interface JobResult {
  outcome: "done" | "partial" | "skipped";
  processed: number;
  note?: string;
  /** Per-source health reports, so one job can report several readers. */
  health?: HealthReport[];
}

export interface JobRunSummary extends Omit<JobResult, "outcome"> {
  outcome: JobResult["outcome"] | "failed";
  job: string;
  ms: number;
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

/**
 * Take the job's lease in one atomic statement. Returns the job's saved state,
 * or null when another run still holds the lease.
 */
export async function acquireLease(job: string, leaseMs: number): Promise<Record<string, unknown> | null> {
  const rows = await q<{ state: Record<string, unknown> }>(
    `INSERT INTO job_state (job, state, lease_until)
     VALUES ($1, '{}'::jsonb, now() + make_interval(secs => $2::double precision))
     ON CONFLICT (job) DO UPDATE SET lease_until = EXCLUDED.lease_until
       WHERE job_state.lease_until IS NULL OR job_state.lease_until < now()
     RETURNING state`,
    [job, leaseMs / 1000],
  );
  return rows[0]?.state ?? null;
}

export async function releaseLease(job: string): Promise<void> {
  await q("UPDATE job_state SET lease_until = NULL WHERE job = $1", [job]);
}

export async function runJob(
  job: string,
  /** Health sources this job feeds; all are marked failing if the job crashes. */
  sources: string[],
  fn: (ctx: JobContext) => Promise<JobResult>,
  budgetMs = DEFAULT_BUDGET_MS,
): Promise<JobRunSummary> {
  const started = new Date();
  const deadline = started.getTime() + budgetMs;
  const state = await acquireLease(job, budgetMs + LEASE_SLACK_MS);
  if (state === null) {
    const note = "skipped: another run of this job is still in progress";
    await q(
      "INSERT INTO job_runs (job, started_at, finished_at, outcome, processed, note) VALUES ($1,$2,now(),'skipped',0,$3)",
      [job, started, note],
    );
    await logInfo(job, note);
    return { outcome: "skipped", processed: 0, note, job, ms: Date.now() - started.getTime() };
  }
  try {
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
    const outcome: JobRunSummary["outcome"] = failed ? "failed" : result.outcome;
    const note = failed
      ? errorText(failed)
      : [result.note, ctx.retries ? `${ctx.retries} retries` : ""].filter(Boolean).join("; ");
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
    return { ...result, outcome, job, ms: finished.getTime() - started.getTime(), note };
  } finally {
    // If this fails the lease simply runs out on its own; say so rather than hide it.
    await releaseLease(job).catch((e) =>
      console.error(JSON.stringify({ job, leaseNotReleased: errorText(e) })),
    );
  }
}

export const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
