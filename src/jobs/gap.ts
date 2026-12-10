import { RUN_SLACK_MS } from "@/lib/schedule";
import { aiKeyPresent, spentOn } from "@/lib/ai";
import { getSettings } from "@/lib/settings";
import { runJob, type HealthReport, type JobContext, type JobResult } from "@/jobs/runner";
import { PAIR_RULES, queueCounts, refreshCandidates, runFinal, runTriage } from "@/desks/gap/pairs";
import { scanGaps } from "@/desks/gap/scan";

// The cross-venue gap desk's two jobs.
//   pairs:    find candidate pairs and have the AI check them (slow, costs money, capped).
//   gap-scan: read both order books for confirmed pairs and write calls (fast, free).

/** The AI job gets a longer budget than the data jobs; still far below the function limit. */
export const PAIRS_BUDGET_MS = 150_000;

export async function pairsJob(ctx: JobContext): Promise<JobResult> {
  const state = ctx.state as { candidatesAt?: number };
  const notes: string[] = [];
  let processed = 0;

  // 1. Candidate search (no AI): at most hourly.
  const due = !state.candidatesAt || Date.now() - state.candidatesAt > PAIR_RULES.candidateRefreshMinutes * 60_000 - RUN_SLACK_MS;
  if (due) {
    const c = await refreshCandidates();
    await ctx.saveState({ ...state, candidatesAt: Date.now() });
    notes.push(`searched ${c.polyus.toLocaleString()} Polymarket US and ${c.kalshi.toLocaleString()} Kalshi markets: ${c.queued} new pair(s) queued`);
  }

  // 2. The AI checks, cheapest first. Each stage stops when the key is missing,
  //    the daily cap is reached, or the time budget is nearly used.
  let stopped: string | null = null;
  let stoppedKind: string | null = null;
  let cost = 0;
  let errors = 0;
  let matches = 0;
  if (aiKeyPresent()) {
    const triage = await runTriage(() => ctx.hasTime(110_000));
    cost += triage.costUsd;
    errors += triage.errors;
    processed += triage.decided + triage.passedOn;
    if (triage.asked) notes.push(`first pass: ${triage.asked} market(s) asked, ${triage.passedOn} pair(s) passed on, ${triage.decided - triage.reused} ruled out`);
    stopped = triage.stoppedMessage;
    stoppedKind = triage.stopped;
    if (!triage.stopped) {
      const fin = await runFinal(() => ctx.hasTime(80_000));
      cost += fin.costUsd;
      errors += fin.errors;
      matches = fin.matches + triage.matches;
      processed += fin.decided;
      const reused = triage.reused + fin.reused;
      if (fin.asked || reused) {
        notes.push(
          `careful check: ${fin.asked} asked, ${fin.decided + triage.reused} decided (${reused} from a checked sibling with the same wording), ` +
            `${fin.matches + triage.matches} match(es), ${fin.nearMisses} near-miss(es)`,
        );
      }
      stopped = fin.stoppedMessage;
      stoppedKind = fin.stopped;
    }
  } else {
    stopped = "waiting for the Anthropic key: ANTHROPIC_API_KEY is not set in Vercel";
    stoppedKind = "no key";
  }

  const queue = await queueCounts();
  const settings = await getSettings();
  const spent = await spentOn();
  const detail = {
    waitingFirstPass: queue.triage,
    waitingCarefulCheck: queue.final,
    matchesThisRun: matches,
    spentTodayUsd: Math.round(spent * 100) / 100,
    dailyCapUsd: settings.ai.dailyCapUsd,
    costThisRunUsd: Math.round(cost * 10000) / 10000,
    errorsThisRun: errors,
    repeatedlyFailing: queue.failing,
  };
  // Reaching the cap is the designed wait, not a failure. A missing or rejected key is.
  const down = stoppedKind === "no key" || stoppedKind === "key rejected" || stoppedKind === "rate limited";
  const health: HealthReport[] = [
    down
      ? { source: "gap.matching", ok: false, error: stopped ?? "stopped", detail }
      : { source: "gap.matching", ok: true, detail: { ...detail, waiting: stoppedKind === "cap reached" ? stopped : undefined } },
  ];
  if (stopped) notes.push(stopped);
  const waiting = queue.triage + queue.final;
  return {
    outcome: waiting > 0 ? "partial" : "done",
    processed,
    note: [...notes, waiting ? `${waiting} pair(s) still waiting` : ""].filter(Boolean).join("; "),
    health,
  };
}

export async function gapScanJob(ctx: JobContext): Promise<JobResult> {
  const state = ctx.state as { feeChangesAt?: number };
  const opts = { deadline: ctx.deadline - 2000, onRetry: ctx.onRetry };
  const r = await scanGaps(() => ctx.hasTime(8000), opts, state);
  await ctx.saveState(state);
  const left = r.pairs - r.scanned;
  const detail = {
    confirmedPairs: r.pairs,
    scanned: r.scanned,
    withGapAfterFees: r.withGap,
    callsWritten: r.ideasWritten * 2,
    repeats: r.repeats,
    noCallBecause: r.blocked,
    errors: r.errors.length,
  };
  // Failing only when nothing could be read at all; isolated misses are listed.
  const allFailed = r.pairs > 0 && r.scanned === 0 && r.errors.length > 0;
  return {
    outcome: left > 0 ? "partial" : "done",
    processed: r.ideasWritten,
    note: `${r.pairs} confirmed pair(s), ${r.scanned} scanned, ${r.withGap} with a gap after fees${r.errors.length ? `; ${r.errors.length} error(s): ${r.errors.slice(0, 2).join(" | ")}` : ""}`,
    health: [
      allFailed
        ? { source: "gap.scan", ok: false, error: r.errors.slice(0, 3).join(" | "), detail }
        : { source: "gap.scan", ok: true, detail: { ...detail, sampleErrors: r.errors.slice(0, 3) } },
    ],
  };
}

export const runPairs = () => runJob("gap.matching", ["gap.matching"], pairsJob, PAIRS_BUDGET_MS);
export const runGapScan = () => runJob("gap.scan", ["gap.scan"], gapScanJob);
