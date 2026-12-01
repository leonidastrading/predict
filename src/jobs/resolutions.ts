import { q } from "@/lib/db";
import { errorText, logFallback } from "@/lib/health";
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
    `SELECT market_id FROM markets
     WHERE venue = $1 AND NOT resolved
       AND ((close_time IS NOT NULL AND close_time < now())
         OR status IN ('closed','determined','disputed','amended','finalized','MARKET_STATUS_CLOSED','MARKET_STATUS_RESOLVING','MARKET_STATUS_RESOLVED'))
     ORDER BY result_checked_at ASC NULLS FIRST, close_time ASC LIMIT $2`,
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
  for (let i = 0; i < pDue.length && ctx.hasTime(5000); i += 50) {
    const batch = pDue.slice(i, i + 50);
    try {
      const res = await fetchPolyMarketBySlugs(batch, opts);
      for (const m of res.markets ?? []) {
        if (m.status !== "MARKET_STATUS_RESOLVED") continue;
        const st = await fetchPolySettlement(m.slug, opts);
        const r = parsePolyResolution(m, st);
        if (r && (await saveResolution(r))) written += 1;
      }
      await markChecked("polyus", batch);
      pChecked += batch.length;
    } catch (e) {
      pErr = errorText(e);
      break;
    }
  }
  health.push(
    pErr
      ? { source: "polyus.resolutions", ok: false, error: pErr }
      : { source: "polyus.resolutions", ok: true, detail: { checked: pChecked, due: pDue.length } },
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
