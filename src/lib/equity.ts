import { q } from "@/lib/db";
import { logLine } from "@/lib/log";
import type { Ledger, Position } from "@/lib/ledger";

// The paper book's value over time, closed AND open positions: at each moment,
// the profit or loss of the positions already settled plus every open
// position marked at our side's midpoint in the last two-sided price this
// tool logged at or before that moment (before any exit fee). Display only:
// it never changes a call, a score or the book.

export interface BookPoint {
  at: Date;
  /** Settled positions, after fees. */
  closed: number;
  /** Open positions at the midpoint then, less what they cost with the entry fee. */
  open: number;
  total: number;
  openPositions: number;
  /** Open positions with no two-sided price logged yet (counted at what they cost). */
  unpriced: number;
}

/** A market's YES midpoint at a moment, or null when none was logged by then. */
export type MidAt = (venue: string, marketId: string, at: Date) => number | null;

const isOpenAt = (p: Position, t: number) => p.openedAt.getTime() <= t && (p.closedAt === null || p.closedAt.getTime() > t);

/** Pure: the book's closed and open value at each of `times`. */
export function bookCurve(positions: Position[], times: Date[], midAt: MidAt): BookPoint[] {
  return times.map((at) => {
    const t = at.getTime();
    let closed = 0;
    let open = 0;
    let openPositions = 0;
    let unpriced = 0;
    for (const p of positions) {
      if (p.status === "closed" && p.closedAt && p.closedAt.getTime() <= t) {
        closed += p.pnl ?? 0;
        continue;
      }
      if (!isOpenAt(p, t)) continue;
      openPositions += 1;
      let priced = true;
      for (const l of p.legs) {
        const mid = midAt(l.venue, l.marketId, at);
        if (mid === null) {
          priced = false;
          continue; // counted at what it cost: no gain, no loss
        }
        const side = l.side === "yes" ? mid : 1 - mid;
        open += l.contracts * side - l.cost - l.fee;
      }
      if (!priced) unpriced += 1;
    }
    const r2 = (n: number) => Math.round(n * 100) / 100;
    return { at, closed: r2(closed), open: r2(open), total: r2(closed + open), openPositions, unpriced };
  });
}

/** The moments to draw: evenly spaced from the first position to now (at most `max`), plus every close. */
export function curveTimes(positions: Position[], now: Date, max = 200): Date[] {
  if (positions.length === 0) return [];
  const start = Math.min(...positions.map((p) => p.openedAt.getTime()));
  const end = now.getTime();
  const hour = 3600_000;
  const step = Math.max(hour, Math.ceil((end - start) / max / hour) * hour);
  const ts = new Set<number>();
  for (let t = start; t < end; t += step) ts.add(t);
  ts.add(end);
  for (const p of positions) if (p.closedAt && p.closedAt.getTime() <= end) ts.add(p.closedAt.getTime());
  return [...ts].sort((a, b) => a - b).map((t) => new Date(t));
}

/** The book's curve, with the midpoints read from the logged prices. */
export async function loadBookCurve(ledger: Ledger, now: Date = new Date()): Promise<BookPoint[]> {
  const positions = ledger.positions;
  const times = curveTimes(positions, now);
  if (times.length === 0) return [];
  // Only the (market, moment) pairs where a position on that market is open.
  const venues: string[] = [];
  const ids: string[] = [];
  const ats: string[] = [];
  const seen = new Set<string>();
  for (const at of times) {
    const t = at.getTime();
    for (const p of positions) {
      if (!isOpenAt(p, t)) continue;
      for (const l of p.legs) {
        const k = `${l.venue}|${l.marketId}|${t}`;
        if (seen.has(k)) continue;
        seen.add(k);
        venues.push(l.venue);
        ids.push(l.marketId);
        ats.push(at.toISOString());
      }
    }
  }
  const t0 = Date.now();
  const rows = ats.length
    ? await q<{ venue: string; market_id: string; at: Date; yes_bid: string | null; yes_ask: string | null }>(
        `SELECT x.venue, x.market_id, x.at, s.yes_bid, s.yes_ask
         FROM unnest($1::text[], $2::text[], $3::timestamptz[]) AS x(venue, market_id, at)
         LEFT JOIN LATERAL (
           SELECT yes_bid, yes_ask FROM price_snapshots s
           WHERE s.venue = x.venue AND s.market_id = x.market_id AND s.read_at <= x.at
             AND s.yes_bid > 0 AND s.yes_ask < 1 AND s.yes_ask >= s.yes_bid
           ORDER BY s.read_at DESC LIMIT 1
         ) s ON true`,
        [venues, ids, ats],
      )
    : [];
  logLine({ bookCurve: { points: times.length, lookups: ats.length, ms: Date.now() - t0 } });
  const mids = new Map<string, number>();
  for (const r of rows) {
    if (r.yes_bid === null || r.yes_ask === null) continue;
    mids.set(`${r.venue}|${r.market_id}|${new Date(r.at).getTime()}`, (Number(r.yes_bid) + Number(r.yes_ask)) / 2);
  }
  return bookCurve(positions, times, (v, m, at) => mids.get(`${v}|${m}|${at.getTime()}`) ?? null);
}
