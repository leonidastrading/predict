import { q } from "@/lib/db";
import { buildLedger, loadExitExtremes, type Position } from "@/lib/ledger";
import { logLine, clipText } from "@/lib/log";
import { runJob, type JobContext, type JobResult } from "@/jobs/runner";

// Every hour: one log line with the paper book split by desk and category,
// settled and open, so the book can be reviewed from the platform logs
// without signing in. Read-only: it writes no call and changes no result.
// It also fills the display cache for "if sold early" (exit_cache).

export const BOOK_SUMMARY_JOB = "book.summary";

const r2 = (n: number) => Math.round(n * 100) / 100;

/** Each open leg's YES midpoint in the last two-sided price logged, or null. */
async function midsNow(positions: Position[]): Promise<Map<string, number>> {
  const venues: string[] = [];
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const p of positions)
    for (const l of p.legs) {
      const k = `${l.venue}|${l.marketId}`;
      if (seen.has(k)) continue;
      seen.add(k);
      venues.push(l.venue);
      ids.push(l.marketId);
    }
  const out = new Map<string, number>();
  if (!venues.length) return out;
  const rows = await q<{ venue: string; market_id: string; yes_bid: string | null; yes_ask: string | null }>(
    `SELECT x.venue, x.market_id, s.yes_bid, s.yes_ask
     FROM unnest($1::text[], $2::text[]) AS x(venue, market_id)
     LEFT JOIN LATERAL (
       SELECT yes_bid, yes_ask FROM price_snapshots s
       WHERE s.venue = x.venue AND s.market_id = x.market_id
         AND s.yes_bid > 0 AND s.yes_ask < 1 AND s.yes_ask >= s.yes_bid
       ORDER BY s.read_at DESC LIMIT 1
     ) s ON true`,
    [venues, ids],
  );
  for (const r of rows) {
    if (r.yes_bid === null || r.yes_ask === null) continue;
    out.set(`${r.venue}|${r.market_id}`, (Number(r.yes_bid) + Number(r.yes_ask)) / 2);
  }
  return out;
}

export interface BookGroup {
  closed: number;
  settledPnl: number;
  won: number;
  open: number;
  openCost: number;
  openMark: number;
}

const blank = (): BookGroup => ({ closed: 0, settledPnl: 0, won: 0, open: 0, openCost: 0, openMark: 0 });

/** Pure: the book's positions grouped by desk and by desk/category, open ones marked at `mids`. */
export function summarizeBook(positions: Position[], mids: Map<string, number>) {
  const byDesk: Record<string, BookGroup> = {};
  const byDeskCategory: Record<string, BookGroup> = {};
  const byDay: Record<string, number> = {};
  const openList: { desk: string; title: string; side: string; cost: number; mark: number | null; opened: string }[] = [];
  for (const p of positions) {
    const gs = [(byDesk[p.desk] ??= blank()), (byDeskCategory[`${p.desk}/${p.category}`] ??= blank())];
    if (p.status === "closed") {
      const pnl = p.pnl ?? 0;
      for (const g of gs) {
        g.closed += 1;
        g.settledPnl += pnl;
        if (pnl > 0) g.won += 1;
      }
      const d = (p.closedAt ?? p.openedAt).toISOString().slice(0, 10);
      byDay[d] = (byDay[d] ?? 0) + pnl;
      continue;
    }
    let mark: number | null = 0;
    for (const l of p.legs) {
      const mid = mids.get(`${l.venue}|${l.marketId}`);
      if (mid === undefined) {
        mark = null;
        break;
      }
      mark += l.contracts * (l.side === "yes" ? mid : 1 - mid) - l.cost - l.fee;
    }
    for (const g of gs) {
      g.open += 1;
      g.openCost += p.cost + p.fees;
      g.openMark += mark ?? 0;
    }
    const l0 = p.legs[0];
    openList.push({
      desk: p.desk,
      title: clipText(l0?.title, 70),
      side: p.legs.map((l) => l.side).join("+"),
      cost: r2(p.cost + p.fees),
      mark: mark === null ? null : r2(mark),
      opened: p.openedAt.toISOString().slice(0, 16),
    });
  }
  const round = (o: Record<string, BookGroup>) =>
    Object.fromEntries(
      Object.entries(o).map(([k, g]) => [k, { ...g, settledPnl: r2(g.settledPnl), openCost: r2(g.openCost), openMark: r2(g.openMark) }]),
    );
  return {
    byDesk: round(byDesk),
    byDeskCategory: round(byDeskCategory),
    settledByDay: Object.fromEntries(Object.entries(byDay).sort().map(([d, v]) => [d, r2(v)])),
    open: openList.sort((a, b) => (a.mark ?? 0) - (b.mark ?? 0)),
  };
}

export async function bookSummaryJob(ctx: JobContext): Promise<JobResult> {
  void ctx;
  const l = await buildLedger();
  const mids = await midsNow(l.positions.filter((p) => p.status === "open"));
  const s = summarizeBook(l.positions, mids);
  const desks = l.desks.map((d) => ({
    desk: d.desk,
    baseline: d.baseline,
    calls: d.calls,
    scored: d.scored,
    hitRate: d.hitRate,
    brierOurs: d.brierOurs,
    brierMarket: d.brierMarket,
    refStaked: r2(d.refStaked),
    refPnl: r2(d.refPnl),
    clvMean: d.clvMean,
  }));
  logLine({ bookSummary: { totals: l.totals, book: s.byDesk, byDeskCategory: s.byDeskCategory, settledByDay: s.settledByDay, desks } });
  logLine({ bookOpen: s.open });
  // Keeps the "if sold early" cache filled, so the Calls page reads only calls on open markets.
  await loadExitExtremes();
  return { outcome: "done", processed: l.positions.length, note: `${l.positions.length} position(s) summarised in the logs` };
}

export const runBookSummary = () => runJob(BOOK_SUMMARY_JOB, [], bookSummaryJob, 120_000);
