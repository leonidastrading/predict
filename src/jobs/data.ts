import { runJob, type HealthReport, type JobContext, type JobResult } from "@/jobs/runner";
import { keepFeeChangesFresh } from "@/desks/gap/scan";
import { SOURCE_HEALTH, loadDataMarkets, readSources, scanData, type SourceName, type SourceState } from "@/desks/data/desk";

// The data and forecasts desk's job: read the public forecasts that are due,
// then look at every market the desk reads and make the calls the rules allow.

/** Two large files are read hourly, so this job gets a little longer than the data jobs. */
export const DATA_BUDGET_MS = 60_000;

interface DataState {
  sources?: Partial<Record<SourceName, SourceState>>;
  feeChangesAt?: number;
}

export async function dataJob(ctx: JobContext): Promise<JobResult> {
  const state = ctx.state as DataState;
  state.sources ??= {};
  const opts = { deadline: ctx.deadline - 3000, onRetry: ctx.onRetry };
  const health: HealthReport[] = [];
  const notes: string[] = [];

  const markets = await loadDataMarkets();
  const reads = await readSources(state.sources, markets, opts);
  await ctx.saveState(state as Record<string, unknown>);
  for (const r of reads) {
    health.push(r.ok ? { source: SOURCE_HEALTH[r.source], ok: true, detail: { read: r.note } } : { source: SOURCE_HEALTH[r.source], ok: false, error: r.note });
    notes.push(`${r.source}: ${r.ok ? r.note : `failed (${r.note})`}`);
  }

  const feeProblem = await keepFeeChangesFresh(state, opts);
  const okAt = Object.fromEntries(Object.entries(state.sources).map(([k, v]) => [k, v?.okAt])) as Partial<Record<SourceName, number | undefined>>;
  const scan = await scanData(markets, okAt, opts, () => ctx.hasTime(6000));
  await ctx.saveState(state as Record<string, unknown>);
  if (feeProblem) scan.errors.push(feeProblem);

  const detail = {
    marketsRead: scan.markets,
    termsNotRead: scan.skippedTerms,
    withAnEstimate: scan.estimated,
    orderBooksRead: scan.looked,
    callsWritten: scan.calls,
    repeats: scan.repeats,
    noCallBecause: scan.noCall,
    errors: scan.errors.length,
    sampleErrors: scan.errors.slice(0, 3),
  };
  // The desk is failing only when it could read no order book at all; isolated misses are listed.
  const allFailed = scan.errors.length > 0 && scan.looked === 0 && scan.estimated > 0 && scan.calls === 0 && Object.keys(scan.noCall).every((k) => k === "order book could not be read");
  health.push(allFailed ? { source: "data.desk", ok: false, error: scan.errors.slice(0, 3).join(" | "), detail } : { source: "data.desk", ok: true, detail });
  notes.push(`${scan.markets} market(s) read, ${scan.estimated} with an estimate, ${scan.looked} order book(s) read, ${scan.calls} call(s) written (${scan.repeats} repeat(s))`);
  return { outcome: "done", processed: scan.calls, note: notes.join("; "), health };
}

export const runData = () => runJob("data.desk", ["data.desk"], dataJob, DATA_BUDGET_MS);
