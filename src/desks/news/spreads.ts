import { q } from "@/lib/db";
import { num } from "@/lib/num";

// A study, not a desk: do prices get wider around news? For every headline the
// news desk judged to bear directly on a market, it reads from the logged
// snapshots (and nothing else):
// - the market's bid-ask spread in force just before the headline was first
//   seen, and in force 15, 30 and 60 minutes after;
// - when the market is one leg of a pair once judged the same question on both
//   venues, the cross-venue spread (the difference between the two venues'
//   midpoints, polarity applied) at the same moments.
// Snapshots are written when a price changes, so the price "in force" at a
// moment is the last snapshot at or before it.

export const SPREAD_STUDY = {
  afterMinutes: [15, 30, 60],
  /** A price older than this before the moment is not used. */
  maxStaleMinutes: 180,
  lookbackDays: 30,
} as const;

export interface Snap {
  at: number;
  bid: number | null;
  ask: number | null;
}

/** The two-sided price in force at a moment: the last snapshot at or before it, if fresh enough. */
export function stateAt(snaps: Snap[], t: number, maxStaleMs = SPREAD_STUDY.maxStaleMinutes * 60_000): { bid: number; ask: number } | null {
  let best: Snap | null = null;
  for (const s of snaps) if (s.at <= t && (!best || s.at > best.at)) best = s;
  if (!best || t - best.at > maxStaleMs) return null;
  if (best.bid === null || best.ask === null || !(best.bid > 0) || !(best.ask < 1) || best.ask < best.bid) return null;
  return { bid: best.bid, ask: best.ask };
}

export interface SpreadEvent {
  newsId: number;
  headline: string;
  firstSeenAt: Date;
  venue: string;
  marketId: string;
  title: string;
  /** Bid-ask width in force at -0 and after each step, in dollars (null when no fresh two-sided price). */
  bidAsk: (number | null)[];
  /** Cross-venue spread at the same moments, when the market is in a pair. */
  crossVenue: (number | null)[] | null;
  pairOther: string | null;
}

const r4 = (n: number) => Math.round(n * 1e4) / 1e4;

export function measure(t0: number, own: Snap[], other: Snap[] | null, inverted: boolean): { bidAsk: (number | null)[]; crossVenue: (number | null)[] | null } {
  const moments = [t0 - 1, ...SPREAD_STUDY.afterMinutes.map((m) => t0 + m * 60_000)];
  const bidAsk = moments.map((t) => {
    const s = stateAt(own, t);
    return s ? r4(s.ask - s.bid) : null;
  });
  const crossVenue = other
    ? moments.map((t) => {
        const a = stateAt(own, t);
        const b = stateAt(other, t);
        if (!a || !b) return null;
        const midA = (a.bid + a.ask) / 2;
        const midB = (b.bid + b.ask) / 2;
        return r4(Math.abs(midA - (inverted ? 1 - midB : midB)));
      })
    : null;
  return { bidAsk, crossVenue };
}

async function snapsFor(venue: string, marketId: string, from: Date, to: Date): Promise<Snap[]> {
  const rows = await q<{ read_at: Date; yes_bid: string | null; yes_ask: string | null }>(
    `(SELECT read_at, yes_bid, yes_ask FROM price_snapshots WHERE venue = $1 AND market_id = $2 AND read_at <= $3 ORDER BY read_at DESC LIMIT 1)
     UNION ALL
     (SELECT read_at, yes_bid, yes_ask FROM price_snapshots WHERE venue = $1 AND market_id = $2 AND read_at > $3 AND read_at <= $4)`,
    [venue, marketId, from, to],
  );
  return rows.map((r) => ({ at: new Date(r.read_at).getTime(), bid: num(r.yes_bid), ask: num(r.yes_ask) }));
}

/** Every headline judged to bear directly on a market, with the spreads around it. */
export async function spreadStudy(now: Date = new Date()): Promise<SpreadEvent[]> {
  const events = await q<{ news_id: string; title: string; first_seen_at: Date; published_at: Date | null; venue: string; market_id: string; m_title: string }>(
    `SELECT DISTINCT ON (c.news_id, c.venue, c.market_id) c.news_id, n.title, n.first_seen_at, n.published_at, c.venue, c.market_id,
       COALESCE(m.title, c.market_id) AS m_title
     FROM news_checks c JOIN news_items n ON n.id = c.news_id
     LEFT JOIN markets m ON m.venue = c.venue AND m.market_id = c.market_id
     WHERE c.bears_on = 'direct' AND n.first_seen_at > $1
     ORDER BY c.news_id, c.venue, c.market_id`,
    [new Date(now.getTime() - SPREAD_STUDY.lookbackDays * 86_400_000)],
  );
  const out: SpreadEvent[] = [];
  for (const e of events) {
    const seen = new Date(e.first_seen_at);
    const t0 = e.published_at && new Date(e.published_at) < seen ? new Date(e.published_at).getTime() : seen.getTime();
    const end = new Date(t0 + Math.max(...SPREAD_STUDY.afterMinutes) * 60_000);
    if (end > now) continue; // not enough time has passed to measure after the news
    const own = await snapsFor(e.venue, e.market_id, new Date(t0 - 1), end);
    // The other leg of a pair once judged the same question (any prompt version: this is a study of prices, not a trade).
    const [pair] = await q<{ other_venue: string; other_id: string; polarity: string }>(
      `SELECT CASE WHEN $1 = 'kalshi' THEN 'polyus' ELSE 'kalshi' END AS other_venue,
         CASE WHEN $1 = 'kalshi' THEN d.polyus_market_id ELSE d.kalshi_market_id END AS other_id, d.polarity
       FROM pair_decisions d
       WHERE d.stage = 'final' AND d.verdict = 'match'
         AND (($1 = 'kalshi' AND d.kalshi_market_id = $2) OR ($1 = 'polyus' AND d.polyus_market_id = $2))
       ORDER BY d.id DESC LIMIT 1`,
      [e.venue, e.market_id],
    );
    const other = pair ? await snapsFor(pair.other_venue, pair.other_id, new Date(t0 - 1), end) : null;
    const m = measure(t0, own, other, pair?.polarity === "inverted");
    out.push({
      newsId: Number(e.news_id),
      headline: e.title,
      firstSeenAt: new Date(t0),
      venue: e.venue,
      marketId: e.market_id,
      title: e.m_title,
      bidAsk: m.bidAsk,
      crossVenue: m.crossVenue,
      pairOther: pair ? `${pair.other_venue}:${pair.other_id}` : null,
    });
  }
  return out.sort((a, b) => b.firstSeenAt.getTime() - a.firstSeenAt.getTime());
}

export interface SpreadSummary {
  events: number;
  /** Events with a fresh two-sided price both just before and at the step. */
  measured: number[];
  widened: number[];
  narrowed: number[];
  medianChange: (number | null)[];
  pairedEvents: number;
  pairedMeasured: number[];
  pairedWidened: number[];
  pairedMedianChange: (number | null)[];
}

const median = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return r4(s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2);
};

export function summarize(evts: SpreadEvent[]): SpreadSummary {
  const steps = SPREAD_STUDY.afterMinutes.map((_, i) => i + 1);
  const diffs = (pick: (e: SpreadEvent) => (number | null)[] | null) =>
    steps.map((i) =>
      evts
        .map(pick)
        .filter((v): v is (number | null)[] => v !== null)
        .filter((v) => v[0] !== null && v[i] !== null)
        .map((v) => r4(v[i]! - v[0]!)),
    );
  const own = diffs((e) => e.bidAsk);
  const cross = diffs((e) => e.crossVenue);
  return {
    events: evts.length,
    measured: own.map((d) => d.length),
    widened: own.map((d) => d.filter((x) => x > 0.0001).length),
    narrowed: own.map((d) => d.filter((x) => x < -0.0001).length),
    medianChange: own.map(median),
    pairedEvents: evts.filter((e) => e.crossVenue !== null).length,
    pairedMeasured: cross.map((d) => d.length),
    pairedWidened: cross.map((d) => d.filter((x) => x > 0.0001).length),
    pairedMedianChange: cross.map(median),
  };
}
