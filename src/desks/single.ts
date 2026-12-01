import { q } from "@/lib/db";
import { recordIdea, type CallSource, type NewCall, type RecordedIdea } from "@/lib/calls";
import { errorText } from "@/lib/health";
import { HttpError, OutOfTime, type GetOptions } from "@/lib/http";
import { logLine } from "@/lib/log";
import { num } from "@/lib/num";
import { BOOK_HEARTBEAT_MS, saveCallSnapshot, saveSnapshots } from "@/lib/store";
import { polyusFeeTerms, type FeeTerms } from "@/rules/fees";
import { edgeAfterFees, limitPriceFor, paperBuy, type BookView, type PaperFill, type Side } from "@/rules/fill";
import { marketProbYes } from "@/rules/scoring";
import { feeRows, kalshiTermsFor } from "@/desks/gap/scan";
import { fetchKalshiMarkets, fetchKalshiOrderbooks, kalshiBookSnapshot } from "@/venues/kalshi";
import { fetchPolyBook, polyBookSnapshot } from "@/venues/polyus";
import type { Snapshot, Venue } from "@/venues/types";

// What every desk that calls one market at a time shares: read the market's
// order book now, decide which side (if any) is worth buying at the prices
// shown, size the paper fill from that same book, and log the call on the
// exact snapshot it was made on.

export interface Target {
  venue: Venue;
  marketId: string;
}

const key = (t: Target) => `${t.venue}|${t.marketId}`;

export interface LiveBooks {
  books: Map<string, Snapshot>;
  fees: Map<string, FeeTerms>;
  errors: string[];
}

type LiveReader = (targets: Target[], opts: GetOptions, hasTime: () => boolean) => Promise<LiveBooks>;
let reader: LiveReader = readFromVenues;

/** Tests only: stand in for the venues, so no test touches the network. */
export function setLiveReaderForTests(fake: LiveReader | null): void {
  reader = fake ?? readFromVenues;
}

/** Read the order book and fee terms of each market, now. Markets that could not be read are listed in errors. */
export function readLive(targets: Target[], opts: GetOptions, hasTime: () => boolean): Promise<LiveBooks> {
  return reader(targets, opts, hasTime);
}

async function readFromVenues(targets: Target[], opts: GetOptions, hasTime: () => boolean): Promise<LiveBooks> {
  const books = new Map<string, Snapshot>();
  const fees = new Map<string, FeeTerms>();
  const errors: string[] = [];
  const kalshi = [...new Set(targets.filter((t) => t.venue === "kalshi").map((t) => t.marketId))];
  const polyus = [...new Set(targets.filter((t) => t.venue === "polyus").map((t) => t.marketId))];

  for (let i = 0; i < kalshi.length && hasTime(); i += 100) {
    const batch = kalshi.slice(i, i + 100);
    try {
      const [ob, mk] = await Promise.all([fetchKalshiOrderbooks(batch, opts), fetchKalshiMarkets(batch, opts)]);
      const readAt = new Date();
      const info = new Map((mk.markets ?? []).map((m) => [m.ticker, m]));
      for (const b of ob.orderbooks) {
        const m = info.get(b.ticker);
        books.set(
          key({ venue: "kalshi", marketId: b.ticker }),
          kalshiBookSnapshot(b.ticker, b.orderbook_fp, readAt, {
            lastPrice: num(m?.last_price_dollars) || null,
            volume: num(m?.volume_fp),
            volume24h: num(m?.volume_24h_fp),
            openInterest: num(m?.open_interest_fp),
            status: m?.status ?? null,
          }),
        );
      }
    } catch (e) {
      if (e instanceof OutOfTime) throw e;
      errors.push(`Kalshi order books: ${errorText(e)}`);
    }
  }
  for (let i = 0; i < polyus.length && hasTime(); i += 4) {
    const wave = polyus.slice(i, i + 4);
    const res = await Promise.allSettled(wave.map(async (s) => polyBookSnapshot(s, await fetchPolyBook(s, opts), new Date())));
    res.forEach((r, n) => {
      if (r.status === "fulfilled") books.set(key({ venue: "polyus", marketId: wave[n]! }), r.value);
      else if (r.reason instanceof OutOfTime) throw r.reason;
      else if (r.reason instanceof HttpError && r.reason.status === 404) errors.push(`Polymarket US ${wave[n]}: no longer listed`);
      else errors.push(`Polymarket US book ${wave[n]}: ${errorText(r.reason)}`);
    });
  }

  // Fee terms as each venue publishes them.
  const kRows = await feeRows("kalshi", kalshi);
  for (const id of kalshi) {
    const snap = books.get(key({ venue: "kalshi", marketId: id }));
    if (!snap) continue;
    try {
      fees.set(key({ venue: "kalshi", marketId: id }), await kalshiTermsFor(kRows.get(id), snap.readAt, opts));
    } catch (e) {
      if (e instanceof OutOfTime) throw e;
      errors.push(`Kalshi fee for ${id}: ${errorText(e)}`);
    }
  }
  const pRows = await feeRows("polyus", polyus);
  for (const id of polyus) fees.set(key({ venue: "polyus", marketId: id }), polyusFeeTerms(pRows.get(id)?.fee_schedule?.coefficient ?? null));

  // The same reads also feed the ordinary price history (written only when changed).
  await saveSnapshots([...books.values()], { onlyIfChanged: true, heartbeatMs: BOOK_HEARTBEAT_MS });
  return { books, fees, errors };
}

export const bookKey = key;
const view = (s: Snapshot): BookView => ({ yesBids: s.yesBids ?? [], yesAsks: s.yesAsks ?? [] });

export interface SideChoice {
  side: Side;
  /** The dearest price worth paying for that side, given our probability and the smallest edge accepted. */
  limitPrice: number | null;
  fill: PaperFill;
  edge: number | null;
}

export type Choice = { ok: true; choice: SideChoice } | { ok: false; why: string };

/**
 * Which side, if either, is worth buying at the prices shown. A side
 * qualifies when our probability that it pays beats what it costs, fee
 * included, by at least the smallest edge the desk accepts. The fill is taken
 * from the book level by level up to the stake, never past the limit price.
 */
export function chooseSide(pYes: number, snap: Snapshot, terms: FeeTerms, rule: { minEdge: number; stake: number }): Choice {
  if (!terms.usable) return { ok: false, why: terms.why ?? "the venue's fee for this market is not known" };
  if (marketProbYes(snap.yesBid, snap.yesAsk) === null) return { ok: false, why: "no two-sided price" };
  let best: SideChoice | null = null;
  for (const side of ["yes", "no"] as const) {
    const pSide = side === "yes" ? pYes : 1 - pYes;
    const limitPrice = limitPriceFor(pSide, rule.minEdge, terms);
    if (limitPrice === null) continue;
    const fill = paperBuy(side, view(snap), terms, { maxDollars: rule.stake, limitPrice });
    if (fill.contracts <= 0) continue;
    const edge = edgeAfterFees(pSide, fill);
    if (edge === null || edge < rule.minEdge - 1e-9) continue;
    if (!best || edge > (best.edge ?? -Infinity)) best = { side, limitPrice, fill, edge };
  }
  return best ? { ok: true, choice: best } : { ok: false, why: "our estimate is inside the market's price once fees are counted" };
}

/** Buy one given side at the prices shown, whatever its edge (the baselines do this). */
export function takeSide(side: Side, pYes: number, snap: Snapshot, terms: FeeTerms, stake: number): Choice {
  if (!terms.usable) return { ok: false, why: terms.why ?? "the venue's fee for this market is not known" };
  if (marketProbYes(snap.yesBid, snap.yesAsk) === null) return { ok: false, why: "no two-sided price" };
  const fill = paperBuy(side, view(snap), terms, { maxDollars: stake });
  if (fill.contracts <= 0) return { ok: false, why: "nothing offered on that side" };
  return { ok: true, choice: { side, limitPrice: null, fill, edge: edgeAfterFees(side === "yes" ? pYes : 1 - pYes, fill) } };
}

export interface SingleCall {
  desk: string;
  ourProbYes: number;
  reasons: string;
  /** Sources other than the order book itself. */
  sources: CallSource[];
  aiModel?: string | null;
  promptVersion?: string | null;
  extra?: Record<string, unknown>;
}

/**
 * Log one call on the snapshot it was made on. Several desks calling the same
 * read at the same moment may share one stored snapshot (pass its id).
 */
export async function writeSingleCall(
  call: SingleCall,
  snap: Snapshot,
  terms: FeeTerms,
  c: SideChoice,
  madeAt: Date = new Date(),
  storedSnapshotId?: number,
): Promise<RecordedIdea> {
  const snapshotId = storedSnapshotId ?? (await saveCallSnapshot(snap));
  const leg: NewCall = {
    desk: call.desk,
    venue: snap.venue,
    marketId: snap.marketId,
    side: c.side,
    ourProbYes: call.ourProbYes,
    snapshotId,
    feeTerms: terms,
    limitPrice: c.limitPrice,
    fill: c.fill,
    edgeAfterFees: c.edge,
    reasons: call.reasons,
    sources: [...call.sources, { title: `${snap.venue === "kalshi" ? "Kalshi" : "Polymarket US"} order book`, url: null, firstSeenAt: snap.readAt.toISOString() }],
    aiModel: call.aiModel ?? null,
    promptVersion: call.promptVersion ?? null,
    extra: call.extra,
  };
  const res = await recordIdea([leg], { madeAt });
  // One line per call in the platform logs, so calls can be reviewed without signing in.
  logLine({
    call: {
      id: res.ids[0], repeat: res.repeat, desk: call.desk, venue: snap.venue, market: snap.marketId, side: c.side,
      ours: call.ourProbYes, bid: snap.yesBid, ask: snap.yesAsk, avgPrice: c.fill.avgPrice, contracts: c.fill.contracts, edge: c.edge,
    },
  });
  return res;
}

/** This desk's latest call on this market (either side), if any. */
export async function lastCall(desk: string, t: Target): Promise<{ madeAt: Date; ourProbYes: number; side: Side } | null> {
  const [r] = await q<{ made_at: Date; our_prob_yes: string; side: Side }>(
    "SELECT made_at, our_prob_yes, side FROM calls WHERE desk = $1 AND venue = $2 AND market_id = $3 ORDER BY made_at DESC, id DESC LIMIT 1",
    [desk, t.venue, t.marketId],
  );
  return r ? { madeAt: new Date(r.made_at), ourProbYes: Number(r.our_prob_yes), side: r.side } : null;
}

/** The last logged two-sided price of each market, for a cheap first look before reading live books. */
export async function lastQuotes(targets: Target[]): Promise<Map<string, { bid: number | null; ask: number | null; readAt: Date }>> {
  const out = new Map<string, { bid: number | null; ask: number | null; readAt: Date }>();
  for (const venue of ["kalshi", "polyus"] as const) {
    const ids = targets.filter((t) => t.venue === venue).map((t) => t.marketId);
    if (ids.length === 0) continue;
    const rows = await q<{ market_id: string; yes_bid: string | null; yes_ask: string | null; read_at: Date }>(
      `SELECT DISTINCT ON (market_id) market_id, yes_bid, yes_ask, read_at FROM price_snapshots
       WHERE venue = $1 AND market_id = ANY($2::text[]) ORDER BY market_id, read_at DESC`,
      [venue, ids],
    );
    for (const r of rows) out.set(key({ venue, marketId: r.market_id }), { bid: num(r.yes_bid), ask: num(r.yes_ask), readAt: new Date(r.read_at) });
  }
  return out;
}

// ---- from estimates to calls, the part every single-market desk shares ----

export interface Candidate {
  target: Target;
  desk: string;
  /** Our probability that the market resolves YES. */
  p: number;
  /** Builds the call once the side and fill are known. */
  call: (snap: Snapshot, choice: SideChoice) => SingleCall;
}

export interface CallRule {
  minEdge: number;
  stake: number;
  /** A market already called is called again only when our estimate has moved this much, or the side has changed... */
  callAgainWhenEstimateMovesBy: number;
  /** ...and then at most once in this many minutes. */
  repeatEveryMinutes: number;
}

export interface CallOutcome {
  looked: number;
  calls: number;
  repeats: number;
  noCall: Record<string, number>;
  errors: string[];
}

/**
 * Take a desk's estimates to calls: a cheap first look at the last logged
 * price, a live read of the order books that could matter, the side choice,
 * the one-call-per-view rule, then the calls, largest edge first.
 */
export async function callCandidates(
  cands: Candidate[],
  rule: CallRule,
  opts: GetOptions,
  hasTime: () => boolean,
  clock: () => Date = () => new Date(),
): Promise<CallOutcome> {
  const out: CallOutcome = { looked: 0, calls: 0, repeats: 0, noCall: {}, errors: [] };
  const note = (why: string) => {
    out.noCall[why] = (out.noCall[why] ?? 0) + 1;
  };
  const now = clock();
  // A market with a logged price that leaves no room is not worth a live read.
  const quotes = await lastQuotes(cands.map((c) => c.target));
  const live = cands.filter((c) => {
    const quote = quotes.get(key(c.target));
    if (!quote || quote.bid === null || quote.ask === null) return true;
    if (Math.max(c.p - quote.ask, quote.bid - c.p) >= rule.minEdge - 0.02) return true;
    note("our estimate is inside the market's last logged price");
    return false;
  });
  if (live.length === 0) return out;

  const read = await readLive(live.map((c) => c.target), opts, hasTime);
  out.errors.push(...read.errors);
  const ready: { c: Candidate; snap: Snapshot; terms: FeeTerms; choice: SideChoice }[] = [];
  for (const c of live) {
    const snap = read.books.get(key(c.target));
    const terms = read.fees.get(key(c.target));
    if (!snap || !terms) {
      note("order book could not be read");
      continue;
    }
    out.looked += 1;
    const choice = chooseSide(c.p, snap, terms, { minEdge: rule.minEdge, stake: rule.stake });
    if (!choice.ok) {
      note(choice.why);
      continue;
    }
    const last = await lastCall(c.desk, c.target);
    if (last) {
      // One call per view. The market is called again only when our own estimate has moved, or the side has changed.
      const moved = Math.abs(last.ourProbYes - c.p) >= rule.callAgainWhenEstimateMovesBy || last.side !== choice.choice.side;
      if (!moved) {
        note("already called, and our estimate has not moved since");
        continue;
      }
      if (now.getTime() - last.madeAt.getTime() < rule.repeatEveryMinutes * 60_000) {
        note("already called within the hour");
        continue;
      }
    }
    ready.push({ c, snap, terms, choice: choice.choice });
  }

  // Largest edge first, so when several calls arrive together the paper book meets the strongest first.
  ready.sort((x, y) => (y.choice.edge ?? 0) - (x.choice.edge ?? 0));
  for (const { c, snap, terms, choice } of ready) {
    try {
      const res = await writeSingleCall(c.call(snap, choice), snap, terms, choice, clock());
      out.calls += 1;
      if (res.repeat) out.repeats += 1;
    } catch (e) {
      if (e instanceof OutOfTime) throw e;
      out.errors.push(`${c.target.marketId}: ${errorText(e)}`);
    }
  }
  return out;
}
