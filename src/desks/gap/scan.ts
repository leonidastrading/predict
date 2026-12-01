import { q } from "@/lib/db";
import { recordIdea, type NewCall } from "@/lib/calls";
import { errorText, logFallback } from "@/lib/health";
import { OutOfTime, type GetOptions } from "@/lib/http";
import { num, pct } from "@/lib/num";
import { BOOK_HEARTBEAT_MS, saveCallSnapshot, saveSeries, saveSnapshots } from "@/lib/store";
import { kalshiFeeTerms, polyusFeeTerms, type FeeTerms } from "@/rules/fees";
import type { BookView } from "@/rules/fill";
import { GAP_RULES, bestLockedGap, consensusYesA, quotedGap } from "@/rules/gap";
import { activePairs, syncPairWatch, type PairRow } from "@/desks/gap/pairs";
import {
  fetchKalshiEventFeeChanges,
  fetchKalshiMarkets,
  fetchKalshiOrderbooks,
  fetchKalshiSeries,
  kalshiBookSnapshot,
} from "@/venues/kalshi";
import { fetchPolyBook, polyBookSnapshot } from "@/venues/polyus";
import type { Snapshot } from "@/venues/types";

// The gap scan. For every confirmed, still-valid pair it reads both order
// books within a second or two of each other, works out whether opposite
// sides can be bought for less than $1 after both venues' fees, and if so
// writes two linked calls on the exact snapshots it read.

export const DESK = "gap";

export interface FeeRow {
  market_id: string;
  event_id: string | null;
  series_id: string | null;
  fee_schedule: { model?: string; venueFeeType?: string | null; multiplier?: number | null; coefficient?: number | null };
  /** The series as last read (Kalshi), which may be newer than the catalogue version. */
  series_raw: { fee_type?: string; fee_multiplier?: number } | null;
}

export async function feeRows(venue: "kalshi" | "polyus", ids: string[]): Promise<Map<string, FeeRow>> {
  if (ids.length === 0) return new Map();
  const rows = await q<FeeRow>(
    `SELECT m.market_id, v.event_id, v.series_id, v.fee_schedule,
       (SELECT sv.raw FROM series_versions sv
        WHERE sv.venue = m.venue AND sv.series_id = v.series_id ORDER BY sv.id DESC LIMIT 1) AS series_raw
     FROM markets m JOIN market_versions v ON v.id = m.latest_version_id
     WHERE m.venue = $1 AND m.market_id = ANY($2::text[])`,
    [venue, ids],
  );
  return new Map(rows.map((r) => [r.market_id, r]));
}

/** Kalshi fee terms from what has already been logged (no network). */
export async function kalshiTermsLogged(row: FeeRow | undefined, at: Date): Promise<FeeTerms> {
  if (!row) return kalshiFeeTerms({ feeType: null, multiplier: null });
  const feeType = row.series_raw?.fee_type ?? row.fee_schedule?.venueFeeType ?? null;
  const multiplier =
    typeof row.series_raw?.fee_multiplier === "number" ? row.series_raw.fee_multiplier : (row.fee_schedule?.multiplier ?? null);
  const override = row.event_id ? await eventOverrideAt(row.event_id, at) : null;
  return kalshiFeeTerms({ feeType, multiplier, override });
}

/** The event-level fee override in force at `at`, if any (null fields mean "cleared"). */
export async function eventOverrideAt(
  eventId: string,
  at: Date,
): Promise<{ feeType: string | null; multiplier: number | null } | null> {
  const [r] = await q<{ fee_type_override: string | null; fee_multiplier_override: string | null }>(
    `SELECT fee_type_override, fee_multiplier_override FROM event_fee_changes
     WHERE venue = 'kalshi' AND event_id = $1 AND scheduled_at <= $2
     ORDER BY scheduled_at DESC, seen_at DESC LIMIT 1`,
    [eventId, at],
  );
  if (!r) return null;
  if (r.fee_type_override === null && r.fee_multiplier_override === null) return null;
  return { feeType: r.fee_type_override, multiplier: num(r.fee_multiplier_override) };
}

/** Read Kalshi's published event fee overrides and log any new ones. */
export async function refreshEventFeeChanges(opts: GetOptions): Promise<number> {
  let cursor: string | null = null;
  let added = 0;
  for (let page = 0; page < 20; page++) {
    const res = await fetchKalshiEventFeeChanges(cursor, opts);
    for (const c of res.event_fee_changes ?? []) {
      const ins = await q<{ change_id: string }>(
        `INSERT INTO event_fee_changes (venue, change_id, event_id, series_id, fee_type_override, fee_multiplier_override, scheduled_at)
         VALUES ('kalshi', $1, $2, $3, $4, $5, $6) ON CONFLICT (venue, change_id) DO NOTHING RETURNING change_id`,
        [c.id, c.event_ticker, c.series_ticker ?? null, c.fee_type_override ?? null, c.fee_multiplier_override ?? null, c.scheduled_ts],
      );
      added += ins.length;
    }
    cursor = res.cursor || null;
    if (!cursor) break;
  }
  return added;
}

/** Re-read Kalshi's event fee overrides at most hourly. Returns a problem to report, or null. */
export async function keepFeeChangesFresh(state: { feeChangesAt?: number }, opts: GetOptions): Promise<string | null> {
  if (state.feeChangesAt && Date.now() - state.feeChangesAt <= 3600_000) return null;
  try {
    await refreshEventFeeChanges(opts);
    state.feeChangesAt = Date.now();
    return null;
  } catch (e) {
    if (e instanceof OutOfTime) throw e;
    return `Kalshi fee overrides: ${errorText(e)}`;
  }
}

/** Kalshi fee terms for the scan: logged facts, or a direct read of the series when none are logged yet. */
export async function kalshiTermsFor(row: FeeRow | undefined, at: Date, opts: GetOptions): Promise<FeeTerms> {
  const logged = await kalshiTermsLogged(row, at);
  if (logged.usable || !row?.series_id || logged.feeType) return logged;
  // The catalogue has not read this series yet. Read it now rather than guess.
  const s = await fetchKalshiSeries(row.series_id, opts);
  await saveSeries("kalshi", row.series_id, s as unknown as Record<string, unknown>);
  row.series_raw = { fee_type: s.fee_type, fee_multiplier: s.fee_multiplier };
  await logFallback("gap.scan", `Fee details for Kalshi series ${row.series_id} were missing from the catalogue; read them directly for the spread scan`);
  return kalshiTermsLogged(row, at);
}

const view = (s: Snapshot): BookView => ({ yesBids: s.yesBids ?? [], yesAsks: s.yesAsks ?? [] });
const cents = (p: number | null | undefined) => (p === null || p === undefined ? "no price" : `about ${Math.round(p * 100)} cents`);

export interface PairQuote {
  pair: PairRow;
  kalshi: Snapshot;
  polyus: Snapshot;
  termsK: FeeTerms;
  termsP: FeeTerms;
}

export interface GapAssessment {
  /** Distance between the two venues' mid prices for the same outcome. */
  quoted: number | null;
  consensusYesKalshi: number | null;
  best: ReturnType<typeof bestLockedGap>;
  /** Why no call can be made, in plain words; empty when one can. */
  blocked: string;
}

/**
 * Pure: what the two books say about one pair. For a call the two reads must
 * be close together; a page showing the last logged books may relax that.
 */
export function assessPair(
  x: PairQuote,
  stake = GAP_RULES.referenceStake as number,
  opts: { forDisplay?: boolean } = {},
): GapAssessment {
  const bookK = view(x.kalshi);
  const bookP = view(x.polyus);
  const polarity = x.pair.polarity ?? "same";
  const quoted = quotedGap(bookK, bookP, polarity);
  const consensus = consensusYesA(bookK, bookP, polarity);
  const skewMs = Math.abs(x.kalshi.readAt.getTime() - x.polyus.readAt.getTime());
  let blocked = "";
  if (!x.termsK.usable) blocked = x.termsK.why ?? "Kalshi fee not known";
  else if (!x.termsP.usable) blocked = x.termsP.why ?? "Polymarket US fee not known";
  else if (!opts.forDisplay && skewMs > GAP_RULES.maxLegSkewSeconds * 1000) blocked = "the two order books were read too far apart";
  else if (consensus === null) blocked = "one of the two markets has no two-sided price";
  const best = blocked ? null : bestLockedGap(bookK, x.termsK, bookP, x.termsP, polarity, { maxDollars: stake });
  if (!blocked && !best) blocked = "no spread left after both venues' asks and fees";
  return { quoted, consensusYesKalshi: consensus, best, blocked };
}

function reasonsText(x: PairQuote, a: GapAssessment): string {
  const g = a.best!.gap;
  const sideWord = (s: "yes" | "no") => s.toUpperCase();
  return [
    "The same question is priced differently on the two venues.",
    `Buying ${sideWord(a.best!.sideA)} on Kalshi at ${cents(g.legA.avgPrice)} and ${sideWord(a.best!.sideB)} on Polymarket US at ${cents(g.legB.avgPrice)} ` +
      `costs about $${(g.cost / g.contracts).toFixed(2)} a pair for a sure $1.00 if both settle the same way.`,
    `After both venues' fees that locks in about ${(g.edgePerContract * 100).toFixed(1)} cents a contract on ${g.contracts} contracts ` +
      `(about $${g.lockedProfit.toFixed(2)} in all at the $${GAP_RULES.referenceStake} reference stake).`,
    `Our probability is the average of the two venues' mid prices: about ${pct(a.consensusYesKalshi)} that the Kalshi market resolves YES.`,
    `Why they are the same question: ${x.pair.summary}`,
    x.pair.residualRisk && !/^none found/i.test(x.pair.residualRisk) ? `Where the two could settle differently: ${x.pair.residualRisk}` : "",
  ]
    .filter(Boolean)
    .join(" ");
}

export interface ScanOutcome {
  pairs: number;
  scanned: number;
  withGap: number;
  ideasWritten: number;
  repeats: number;
  blocked: Record<string, number>;
  errors: string[];
}

/** Write the two linked calls for a pair whose gap survives fees. Returns true if it was a repeat. */
export async function writeGapCalls(x: PairQuote, a: GapAssessment, madeAt: Date): Promise<{ ids: number[]; repeat: boolean }> {
  const best = a.best!;
  const g = best.gap;
  const polarity = x.pair.polarity ?? "same";
  const pYesK = a.consensusYesKalshi!;
  const pYesP = polarity === "same" ? pYesK : Math.round((1 - pYesK) * 1e4) / 1e4;
  // The calls point at the exact reads they were made on.
  const snapK = await saveCallSnapshot(x.kalshi);
  const snapP = await saveCallSnapshot(x.polyus);
  const shared = {
    desk: DESK,
    limitPrice: null,
    edgeAfterFees: g.edgePerContract,
    reasons: reasonsText(x, a),
    aiModel: x.pair.aiModel,
    promptVersion: x.pair.promptVersion,
  };
  const sources = [
    { title: "Kalshi order book", url: null, firstSeenAt: x.kalshi.readAt.toISOString() },
    { title: "Polymarket US order book", url: null, firstSeenAt: x.polyus.readAt.toISOString() },
    { title: `Match check number ${x.pair.decisionId}`, url: `/spreads#pair-${x.pair.decisionId}`, firstSeenAt: x.pair.decidedAt.toISOString() },
  ];
  const extraBase = {
    pairDecisionId: x.pair.decisionId,
    polarity,
    quotedGap: a.quoted,
    consensusYesKalshi: pYesK,
    minEdge: GAP_RULES.minEdgePerContract,
    referenceStake: GAP_RULES.referenceStake,
    pairContracts: g.contracts,
    pairCost: g.cost,
    pairFees: g.fees,
    lockedProfit: g.lockedProfit,
    depthAvailable: g.depthAvailable,
    limitedBy: g.limitedBy,
  };
  const legK: NewCall = {
    ...shared,
    venue: "kalshi",
    marketId: x.pair.kalshiMarketId,
    side: best.sideA,
    ourProbYes: pYesK,
    snapshotId: snapK,
    feeTerms: x.termsK,
    fill: g.legA,
    sources,
    extra: { ...extraBase, otherVenue: "polyus", otherMarketId: x.pair.polyusMarketId, otherSide: best.sideB },
  };
  const legP: NewCall = {
    ...shared,
    venue: "polyus",
    marketId: x.pair.polyusMarketId,
    side: best.sideB,
    ourProbYes: pYesP,
    snapshotId: snapP,
    feeTerms: x.termsP,
    fill: g.legB,
    sources,
    extra: { ...extraBase, otherVenue: "kalshi", otherMarketId: x.pair.kalshiMarketId, otherSide: best.sideA },
  };
  return recordIdea([legK, legP], { madeAt, groupId: `gap:${x.pair.decisionId}:${madeAt.getTime()}` });
}

const CHUNK = 20;

export async function scanGaps(
  hasTime: () => boolean,
  opts: GetOptions,
  state: { feeChangesAt?: number },
): Promise<ScanOutcome> {
  const out: ScanOutcome = { pairs: 0, scanned: 0, withGap: 0, ideasWritten: 0, repeats: 0, blocked: {}, errors: [] };
  const pairs = await activePairs();
  await syncPairWatch();
  out.pairs = pairs.length;
  if (pairs.length === 0) return out;

  const feeProblem = await keepFeeChangesFresh(state, opts);
  if (feeProblem) out.errors.push(feeProblem);

  const feeK = await feeRows("kalshi", pairs.map((p) => p.kalshiMarketId));
  const feeP = await feeRows("polyus", pairs.map((p) => p.polyusMarketId));
  const note = (why: string) => {
    out.blocked[why] = (out.blocked[why] ?? 0) + 1;
  };

  for (let i = 0; i < pairs.length && hasTime(); i += CHUNK) {
    const chunk = pairs.slice(i, i + CHUNK);
    const tickers = [...new Set(chunk.map((p) => p.kalshiMarketId))];
    let kBooks: Map<string, Snapshot>;
    try {
      const [books, mkts] = await Promise.all([fetchKalshiOrderbooks(tickers, opts), fetchKalshiMarkets(tickers, opts)]);
      const readAt = new Date();
      const info = new Map((mkts.markets ?? []).map((m) => [m.ticker, m]));
      kBooks = new Map(
        books.orderbooks.map((b) => {
          const m = info.get(b.ticker);
          return [
            b.ticker,
            kalshiBookSnapshot(b.ticker, b.orderbook_fp, readAt, {
              lastPrice: num(m?.last_price_dollars) || null,
              volume: num(m?.volume_fp),
              volume24h: num(m?.volume_24h_fp),
              openInterest: num(m?.open_interest_fp),
              status: m?.status ?? null,
            }),
          ];
        }),
      );
    } catch (e) {
      if (e instanceof OutOfTime) throw e;
      out.errors.push(`Kalshi order books: ${errorText(e)}`);
      continue;
    }

    const slugs = [...new Set(chunk.map((p) => p.polyusMarketId))];
    const pBooks = new Map<string, Snapshot>();
    for (let j = 0; j < slugs.length; j += 4) {
      const wave = slugs.slice(j, j + 4);
      const res = await Promise.allSettled(wave.map(async (s) => polyBookSnapshot(s, await fetchPolyBook(s, opts), new Date())));
      res.forEach((r, n) => {
        if (r.status === "fulfilled") pBooks.set(wave[n]!, r.value);
        else out.errors.push(`Polymarket US book ${wave[n]}: ${errorText(r.reason)}`);
      });
    }

    const read: Snapshot[] = [];
    for (const pair of chunk) {
      const kalshi = kBooks.get(pair.kalshiMarketId);
      const polyus = pBooks.get(pair.polyusMarketId);
      if (!kalshi || !polyus) {
        note("order book could not be read");
        continue;
      }
      out.scanned += 1;
      try {
        const termsK = await kalshiTermsFor(feeK.get(pair.kalshiMarketId), kalshi.readAt, opts);
        const termsP = polyusFeeTerms(feeP.get(pair.polyusMarketId)?.fee_schedule?.coefficient ?? null);
        const quote: PairQuote = { pair, kalshi, polyus, termsK, termsP };
        const a = assessPair(quote);
        if (a.blocked) {
          note(a.blocked);
        } else {
          out.withGap += 1;
          const res = await writeGapCalls(quote, a, new Date());
          out.ideasWritten += 1;
          if (res.repeat) out.repeats += 1;
        }
      } catch (e) {
        if (e instanceof OutOfTime) throw e;
        out.errors.push(`${pair.kalshiMarketId} / ${pair.polyusMarketId}: ${errorText(e)}`);
      }
      read.push(kalshi, polyus);
    }
    // The same reads also feed the ordinary price history (written only when changed).
    await saveSnapshots(read, { onlyIfChanged: true, heartbeatMs: BOOK_HEARTBEAT_MS });
  }
  return out;
}

// ---- for the Gaps page ----

export interface PairDisplay {
  pair: PairRow;
  kalshi: Snapshot | null;
  polyus: Snapshot | null;
  assessment: GapAssessment | null;
}

interface SnapDbRow {
  venue: "kalshi" | "polyus";
  market_id: string;
  read_at: Date;
  yes_bid: string | null;
  yes_ask: string | null;
  last_price: string | null;
  yes_bids: [number, number][] | null;
  yes_asks: [number, number][] | null;
  status: string | null;
}

/** The last logged order book for each market (no network). */
export async function latestBooks(venue: "kalshi" | "polyus", ids: string[]): Promise<Map<string, Snapshot>> {
  if (ids.length === 0) return new Map();
  const rows = await q<SnapDbRow>(
    `SELECT DISTINCT ON (market_id) venue, market_id, read_at, yes_bid, yes_ask, last_price, yes_bids, yes_asks, status
     FROM price_snapshots WHERE venue = $1 AND market_id = ANY($2::text[]) AND source = 'book'
     ORDER BY market_id, read_at DESC`,
    [venue, ids],
  );
  return new Map(
    rows.map((r) => {
      const bid = num(r.yes_bid);
      const ask = num(r.yes_ask);
      return [
        r.market_id,
        {
          venue: r.venue, marketId: r.market_id, readAt: new Date(r.read_at), source: "book" as const, yesBid: bid, yesAsk: ask,
          noBid: ask === null ? null : 1 - ask, noAsk: bid === null ? null : 1 - bid, lastPrice: num(r.last_price),
          yesBidSize: r.yes_bids?.[0]?.[1] ?? null, yesAskSize: r.yes_asks?.[0]?.[1] ?? null, yesBids: r.yes_bids ?? [],
          yesAsks: r.yes_asks ?? [], volume: null, volume24h: null, openInterest: null, status: r.status,
        },
      ];
    }),
  );
}

/** Each pair with its last logged books and what they imply, for display only. */
export async function pairDisplays(pairs: PairRow[]): Promise<PairDisplay[]> {
  const kIds = pairs.map((p) => p.kalshiMarketId);
  const pIds = pairs.map((p) => p.polyusMarketId);
  const [kBooks, pBooks, feeK, feeP] = await Promise.all([
    latestBooks("kalshi", kIds),
    latestBooks("polyus", pIds),
    feeRows("kalshi", kIds),
    feeRows("polyus", pIds),
  ]);
  const out: PairDisplay[] = [];
  for (const pair of pairs) {
    const kalshi = kBooks.get(pair.kalshiMarketId) ?? null;
    const polyus = pBooks.get(pair.polyusMarketId) ?? null;
    let assessment: GapAssessment | null = null;
    if (kalshi && polyus) {
      const termsK = await kalshiTermsLogged(feeK.get(pair.kalshiMarketId), kalshi.readAt);
      const termsP = polyusFeeTerms(feeP.get(pair.polyusMarketId)?.fee_schedule?.coefficient ?? null);
      assessment = assessPair({ pair, kalshi, polyus, termsK, termsP }, GAP_RULES.referenceStake, { forDisplay: true });
    }
    out.push({ pair, kalshi, polyus, assessment });
  }
  return out;
}
