import { q, tx } from "@/lib/db";
import { errorText, logFallback } from "@/lib/health";
import { HttpError } from "@/lib/http";
import { getSettings } from "@/lib/settings";
import { BOOK_HEARTBEAT_MS, saveSnapshots } from "@/lib/store";
import { pause, runJob, type HealthReport, type JobContext, type JobResult } from "@/jobs/runner";
import { fetchKalshiOrderbooks, kalshiBookSnapshot } from "@/venues/kalshi";
import { fetchPolyBook, polyBookSnapshot } from "@/venues/polyus";
import type { Snapshot, Venue } from "@/venues/types";

// Order-book snapshots for watched markets, every 30 minutes. Markets that did
// not fit in this run's budget are taken first next run (oldest snapshot first).

export async function watchedMarkets(venue: "kalshi" | "polyus"): Promise<string[]> {
  const rows = await q<{ market_id: string }>(
    `SELECT market_id FROM markets WHERE venue = $1 AND watched
     ORDER BY last_snapshot_at ASC NULLS FIRST`,
    [venue],
  );
  return rows.map((r) => r.market_id);
}

export async function books(ctx: JobContext): Promise<JobResult> {
  const opts = { deadline: ctx.deadline - 2000, onRetry: ctx.onRetry };
  const health: JobResult["health"] = [];
  let processed = 0;

  // Kalshi: 100 books per request.
  const kTickers = await watchedMarkets("kalshi");
  let kDone = 0;
  let kErr: string | null = null;
  for (let i = 0; i < kTickers.length && ctx.hasTime(5000); i += 100) {
    const batch = kTickers.slice(i, i + 100);
    try {
      const res = await fetchKalshiOrderbooks(batch, opts);
      const readAt = new Date();
      const snaps: Snapshot[] = res.orderbooks.map((b) => kalshiBookSnapshot(b.ticker, b.orderbook_fp, readAt));
      processed += await saveSnapshots(snaps, { onlyIfChanged: true, heartbeatMs: BOOK_HEARTBEAT_MS });
      kDone += batch.length;
    } catch (e) {
      kErr = errorText(e);
      break;
    }
    await pause(150);
  }
  health.push(
    kErr
      ? { source: "kalshi.books", ok: false, error: kErr, detail: { watched: kTickers.length, read: kDone } }
      : { source: "kalshi.books", ok: true, detail: { watched: kTickers.length, read: kDone } },
  );

  // Polymarket US: one book per request, a few at a time.
  const pSlugs = await watchedMarkets("polyus");
  let pDone = 0;
  const pErrors: string[] = [];
  const CONC = 4;
  for (let i = 0; i < pSlugs.length && ctx.hasTime(5000); i += CONC) {
    const batch = pSlugs.slice(i, i + CONC);
    const results = await Promise.allSettled(
      batch.map(async (slug) => polyBookSnapshot(slug, await fetchPolyBook(slug, opts), new Date())),
    );
    const snaps: Snapshot[] = [];
    const gone: string[] = [];
    results.forEach((r, j) => {
      if (r.status === "fulfilled") snaps.push(r.value);
      else if (r.reason instanceof HttpError && r.reason.status === 404) gone.push(batch[j]!);
      else pErrors.push(`${batch[j]}: ${errorText(r.reason)}`);
    });
    if (gone.length) {
      // The venue no longer lists these (usually closed in the last hour). Stop
      // watching them; the results job picks up their outcome.
      await q("UPDATE markets SET watched = false, watch_reason = NULL WHERE venue = 'polyus' AND market_id = ANY($1::text[])", [gone]);
      await logFallback("polyus.books", `${gone.length} watched market(s) returned 404 (no longer listed); stopped watching them`, { sample: gone.slice(0, 5) });
    }
    processed += await saveSnapshots(snaps, { onlyIfChanged: true, heartbeatMs: BOOK_HEARTBEAT_MS });
    pDone += snaps.length + gone.length;
    await pause(100);
  }
  // Isolated misses (e.g. a market just closed) are logged; it is "failing" only if most fail.
  const pFailing = pErrors.length > 0 && pErrors.length >= Math.max(1, pDone);
  health.push(
    pFailing
      ? { source: "polyus.books", ok: false, error: pErrors.slice(0, 3).join(" | "), detail: { watched: pSlugs.length, read: pDone, errors: pErrors.length } }
      : { source: "polyus.books", ok: true, detail: { watched: pSlugs.length, read: pDone, errors: pErrors.length, sample: pErrors.slice(0, 3) } },
  );

  const left = kTickers.length - kDone + (pSlugs.length - pDone);
  return {
    outcome: left > 0 ? "partial" : "done",
    processed,
    note: left > 0 ? `${left} watched market(s) left for the next run` : undefined,
    health,
  };
}

export const runBooks = () => runJob("books", ["kalshi.books", "polyus.books"], books);

// ---- watch list ----

export interface WatchCandidate {
  venue: string;
  market_id: string;
  volume_24h: number | null;
}

/**
 * Choose which markets get frequent order-book snapshots. With a venue, only
 * that venue's list is re-picked (used right after its hourly pass finishes,
 * when its volumes are fresh); without one, both are.
 * The reset and the pick happen in one transaction, so the order-book job
 * never sees an empty list in between.
 */
export async function pickWatchlist(venue?: Venue): Promise<{ watched: number }> {
  const s = await getSettings();
  const w = s.watch;
  const perVenue = Math.max(1, Math.floor(w.maxWatched / 2));
  const only = venue ?? null;
  return tx(async (c) => {
    // Markets pinned for a reason (a gap pair) stay watched. Markets with a call
    // are re-pinned below, so their prices keep being read until they close.
    await c.query(
      `UPDATE markets SET watched = false, watch_reason = NULL
       WHERE watched AND watch_reason IN ('auto', 'call') AND ($1::text IS NULL OR venue = $1::text)`,
      [only],
    );
    await c.query(
      `UPDATE markets m SET watched = true, watch_reason = 'call'
       WHERE NOT m.watched AND NOT m.resolved
         AND ($1::text IS NULL OR m.venue = $1::text)
         AND (m.close_time IS NULL OR m.close_time > now())
         AND EXISTS (SELECT 1 FROM calls c WHERE c.venue = m.venue AND c.market_id = m.market_id)`,
      [only],
    );
    await c.query(
      `WITH ranked AS (
         SELECT venue, market_id,
           row_number() OVER (PARTITION BY venue ORDER BY last_volume_24h DESC NULLS LAST, close_time ASC) AS rn
         FROM markets
         WHERE NOT resolved
           AND NOT watched
           AND ($6::text IS NULL OR venue = $6::text)
           AND (tradable_in_mi OR $1::boolean)
           AND (close_time IS NULL OR close_time BETWEEN now() + make_interval(hours => $5::int) AND now() + make_interval(days => $2::int))
           AND (status IS NULL OR status IN ('active','open','MARKET_STATUS_OPEN'))
           AND (venue = 'polyus' OR COALESCE(last_volume_24h, 0) >= $3::numeric)
       )
       UPDATE markets m SET watched = true, watch_reason = 'auto'
       FROM ranked r WHERE m.venue = r.venue AND m.market_id = r.market_id AND r.rn <= $4`,
      [w.includeSports, w.maxDaysToClose, w.minVolume24h, perVenue, w.minHoursToClose, only],
    );
    const n = await c.query<{ n: string }>("SELECT count(*)::text AS n FROM markets WHERE watched");
    return { watched: Number(n.rows[0]?.n ?? 0) };
  }, { label: "pickWatchlist", retry: true });
}

/** Re-pick one venue's watch list and say how it went (never throws). */
export async function refreshWatchlistAfterPass(venue: Venue): Promise<HealthReport> {
  try {
    const r = await pickWatchlist(venue);
    return { source: "job.watchlist", ok: true, detail: { watched: r.watched } };
  } catch (e) {
    return { source: "job.watchlist", ok: false, error: `after the ${venue} pass: ${errorText(e)}` };
  }
}

export const runWatchlist = () =>
  runJob("job.watchlist", ["job.watchlist"], async () => {
    const r = await pickWatchlist();
    return {
      outcome: "done",
      processed: r.watched,
      note: `${r.watched} markets watched`,
      health: [{ source: "job.watchlist", ok: true, detail: r }],
    };
  });
