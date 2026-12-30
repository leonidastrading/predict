import { q } from "@/lib/db";
import { errorText, logFallback } from "@/lib/health";
import { HttpError, OutOfTime } from "@/lib/http";
import { saveResolution } from "@/lib/store";
import { pause, runJob, type JobContext, type JobResult } from "@/jobs/runner";
import { fetchKalshiMarkets, parseKalshiResolution } from "@/venues/kalshi";
import { fetchPolyMarketBySlugs, fetchPolySettlement, parsePolyResolution } from "@/venues/polyus";

// Results as published by each venue, for every catalogued market whose close
// time has passed and that has no final result yet. Oldest close first, so a
// backlog is worked through over several runs.

async function markChecked(venue: string, ids: string[]): Promise<void> {
  await q("UPDATE markets SET result_checked_at = now() WHERE venue = $1 AND market_id = ANY($2::text[])", [venue, ids]);
}

async function dueMarkets(venue: string, limit: number): Promise<string[]> {
  const rows = await q<{ market_id: string }>(
    // Markets we have a call or a logged AI forecast on come first, so the book's own results are
    // never stuck behind the backlog of closed markets nobody called.
    `SELECT m.market_id FROM markets m
     WHERE m.venue = $1 AND NOT m.resolved
       AND ((m.close_time IS NOT NULL AND m.close_time < now())
         OR m.status IN ('closed','determined','disputed','amended','finalized','MARKET_STATUS_CLOSED','MARKET_STATUS_RESOLVING','MARKET_STATUS_RESOLVED'))
     ORDER BY (EXISTS (SELECT 1 FROM calls c WHERE c.venue = m.venue AND c.market_id = m.market_id)
         OR EXISTS (SELECT 1 FROM ai_odds o WHERE o.venue = m.venue AND o.market_id = m.market_id)) DESC,
       m.result_checked_at ASC NULLS FIRST, m.close_time ASC LIMIT $2`,
    [venue, limit],
  );
  return rows.map((r) => r.market_id);
}

export async function resolutions(ctx: JobContext): Promise<JobResult> {
  const opts = { deadline: ctx.deadline - 2000, onRetry: ctx.onRetry };
  const health: NonNullable<JobResult["health"]> = [];
  let written = 0;

  // Kalshi: the market record carries result, settlement value and time.
  const kDue = await dueMarkets("kalshi", 1000);
  let kChecked = 0;
  let kErr: string | null = null;
  for (let i = 0; i < kDue.length && ctx.hasTime(5000); i += 100) {
    const batch = kDue.slice(i, i + 100);
    try {
      const res = await fetchKalshiMarkets(batch, opts);
      for (const m of res.markets ?? []) {
        const r = parseKalshiResolution(m);
        if (r && (await saveResolution(r))) written += 1;
      }
      const seen = new Set((res.markets ?? []).map((m) => m.ticker));
      const missing = batch.filter((t) => !seen.has(t));
      if (missing.length) {
        // Older settled markets move to Kalshi's historical endpoints; flag rather than guess.
        await logFallback(
          "kalshi.resolutions",
          `${missing.length} closed market(s) not returned by GET /markets; they may have moved to Kalshi's historical data. Not resolved yet.`,
          { sample: missing.slice(0, 5) },
        );
      }
      await markChecked("kalshi", batch);
      kChecked += batch.length;
    } catch (e) {
      kErr = errorText(e);
      break;
    }
    await pause(150);
  }
  health.push(
    kErr
      ? { source: "kalshi.resolutions", ok: false, error: kErr }
      : { source: "kalshi.resolutions", ok: true, detail: { checked: kChecked, due: kDue.length } },
  );

  // Polymarket US: status from the market list, value from /settlement.
  const pDue = await dueMarkets("polyus", 500);
  let pChecked = 0;
  let pErr: string | null = null;
  // One market's problem must not hold up the rest: it is noted, left
  // unresolved, and checked again on a later run.
  const noSettlement: string[] = [];
  const pMisses: string[] = [];
  let pSaved = 0;
  for (let i = 0; i < pDue.length && ctx.hasTime(5000); i += 50) {
    const batch = pDue.slice(i, i + 50);
    try {
      const res = await fetchPolyMarketBySlugs(batch, opts);
      for (const m of res.markets ?? []) {
        if (m.status !== "MARKET_STATUS_RESOLVED") continue;
        try {
          const st = await fetchPolySettlement(m.slug, opts);
          const r = parsePolyResolution(m, st);
          if (r && (await saveResolution(r))) {
            written += 1;
            pSaved += 1;
          }
        } catch (e) {
          if (e instanceof OutOfTime) throw e;
          // The venue lists the market as resolved but has no settlement for it (HTTP 404).
          if (e instanceof HttpError && e.status === 404) noSettlement.push(m.slug);
          else pMisses.push(`${m.slug}: ${errorText(e)}`);
        }
      }
      await markChecked("polyus", batch);
      pChecked += batch.length;
    } catch (e) {
      if (e instanceof OutOfTime) throw e;
      pErr = errorText(e);
      break;
    }
  }
  if (noSettlement.length) {
    await logFallback(
      "polyus.resolutions",
      `${noSettlement.length} market(s) are marked resolved by Polymarket US but it has published no settlement for them; left unresolved and checked again later`,
      { sample: noSettlement.slice(0, 5) },
    );
  }
  const pDetail = {
    checked: pChecked,
    due: pDue.length,
    resolvedWithoutSettlement: noSettlement.length,
    errors: pMisses.length,
    sampleErrors: pMisses.slice(0, 3),
  };
  // Failing when the list could not be read, or when every settlement read failed; isolated misses are listed.
  const pFailing = pErr ?? (pMisses.length > 0 && pSaved === 0 ? pMisses.slice(0, 3).join(" | ") : null);
  health.push(
    pFailing
      ? { source: "polyus.resolutions", ok: false, error: pFailing, detail: pDetail }
      : { source: "polyus.resolutions", ok: true, detail: pDetail },
  );

  const left = kDue.length - kChecked + (pDue.length - pChecked);
  return {
    outcome: left > 0 ? "partial" : "done",
    processed: written,
    note: `${written} new result(s)${left > 0 ? `; ${left} left for next run` : ""}`,
    health,
  };
}

export const runResolutions = () => runJob("resolutions", ["kalshi.resolutions", "polyus.resolutions"], resolutions);
