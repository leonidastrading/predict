import { q } from "@/lib/db";
import { loadCalls, type CallRow } from "@/lib/calls";
import { getSettings, type BookSettings } from "@/lib/settings";
import { etDay } from "@/lib/time";
import { GAP_RULES, lockedGap } from "@/rules/gap";
import { paperBuy, type BookView } from "@/rules/fill";
import { payoutPerContract, scoreCall, type CallScore } from "@/rules/scoring";
import { RULES_FROZEN } from "@/rules/version";
import { isBaselineDesk } from "@/desks/base/rules";

// THE LEDGER. Every page and every export reads this one computation, so the
// numbers can never disagree. It is a pure function of three things:
//   1. the calls as logged (never edited),
//   2. the results the venues published,
//   3. the paper-book settings.
// Scoring a call uses only numbers recorded on the call at the moment it was
// made, plus the published result. Changing the book settings re-runs the
// book; it never changes a call or its score.

export interface ResolutionInfo {
  outcome: "yes" | "no" | "scalar" | "disputed" | "void";
  settlementValue: number | null;
  resolvedAt: Date | null;
  seenAt: Date;
  source: string;
}

export interface LedgerCall extends CallRow {
  resolution: ResolutionInfo | null;
  score: CallScore;
  /** How many later calls repeat this one. */
  repeats: number;
  /** True until the rules are frozen and this call was made under the frozen rules. */
  trial: boolean;
  /** Profit or loss of the fill logged on the call, after its fee; null until resolved. */
  referencePnl: number | null;
}

export interface PositionLeg {
  callId: number;
  venue: string;
  marketId: string;
  title: string;
  side: "yes" | "no";
  contracts: number;
  avgPrice: number | null;
  cost: number;
  fee: number;
  outcome: ResolutionInfo["outcome"] | null;
  payout: number | null;
}

export type SkipReason =
  | "desk not in the book"
  | "category not in the book"
  | "not tradable in Michigan"
  | "daily limit reached"
  | "already holding this market"
  | "no fill at this size";

export interface Position {
  key: string;
  desk: string;
  openedAt: Date;
  day: string;
  category: string;
  legs: PositionLeg[];
  cost: number;
  fees: number;
  status: "open" | "closed";
  payout: number | null;
  pnl: number | null;
  closedAt: Date | null;
}

export interface SkippedIdea {
  key: string;
  desk: string;
  at: Date;
  callIds: number[];
  reason: SkipReason;
}

export interface DeskLine {
  desk: string;
  /** A no-skill benchmark: scored like any desk, never part of the paper book. */
  baseline: boolean;
  calls: number;
  repeats: number;
  scored: number;
  unscored: Record<string, number>;
  waiting: number;
  brierOurs: number | null;
  brierMarket: number | null;
  logLossOurs: number | null;
  logLossMarket: number | null;
  beatMarket: number | null;
  /**
   * Every call taken at the fill logged on it (the desk's reference stake),
   * whatever the paper-book settings say. This is the like-for-like number
   * for comparing desks with each other and with the baselines.
   */
  refResolved: number;
  refStaked: number;
  refPnl: number;
  /** The same desk inside the paper book, under the current book settings. */
  positionsOpen: number;
  positionsClosed: number;
  staked: number;
  fees: number;
  pnl: number;
}

export interface EquityPoint {
  at: Date;
  pnl: number;
  cumulative: number;
  positionKey: string;
}

export interface Ledger {
  asOf: Date;
  book: BookSettings;
  calls: LedgerCall[];
  positions: Position[];
  skipped: SkippedIdea[];
  desks: DeskLine[];
  equity: EquityPoint[];
  /**
   * For each baseline: the running profit or loss of every resolved call at
   * its logged fill, in the order the results came in.
   */
  benchmarks: { desk: string; equity: EquityPoint[] }[];
  totals: { calls: number; scored: number; open: number; closed: number; pnl: number; fees: number; staked: number };
}

const key = (venue: string, marketId: string) => `${venue}|${marketId}`;
const round6 = (n: number) => Math.round(n * 1e6) / 1e6;
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

function bookOf(c: CallRow): BookView {
  return { yesBids: c.yesBids, yesAsks: c.yesAsks };
}

/** Pure: calls + published results + book settings -> the whole ledger. */
export function computeLedger(
  calls: CallRow[],
  resolutions: Map<string, ResolutionInfo>,
  book: BookSettings,
  asOf: Date = new Date(),
): Ledger {
  const ordered = [...calls].sort((a, b) => a.madeAt.getTime() - b.madeAt.getTime() || a.id - b.id);
  const repeatCount = new Map<number, number>();
  for (const c of ordered) if (c.repeatOf !== null) repeatCount.set(c.repeatOf, (repeatCount.get(c.repeatOf) ?? 0) + 1);

  // ---- 1. score every call on its own recorded numbers ----
  const ledgerCalls: LedgerCall[] = ordered.map((c) => {
    const resolution = resolutions.get(key(c.venue, c.marketId)) ?? null;
    const score = scoreCall({
      isRepeat: c.repeatOf !== null,
      fillPossible: c.fillPossible,
      ourProbYes: c.ourProbYes,
      marketProbYes: c.yesMid,
      outcome: resolution?.outcome ?? null,
    });
    let referencePnl: number | null = null;
    if (c.fillPossible && c.repeatOf === null && resolution) {
      const pay = payoutPerContract(c.side, resolution.outcome, resolution.settlementValue);
      if (pay !== null) referencePnl = round6(c.fillContracts * pay - c.fillCost - c.fillFee);
    }
    return { ...c, resolution, score, repeats: repeatCount.get(c.id) ?? 0, trial: !RULES_FROZEN, referencePnl };
  });

  // ---- 2. run the paper book over the calls, in time order ----
  const ideas = new Map<string, LedgerCall[]>();
  for (const c of ledgerCalls) {
    if (c.repeatOf !== null) continue; // a repeat is counted, never traded again
    if (isBaselineDesk(c.desk)) continue; // a benchmark, not an idea: it never takes a place in the book
    const k = c.groupId ?? `call-${c.id}`;
    const list = ideas.get(k) ?? [];
    list.push(c);
    ideas.set(k, list);
  }
  const positions: Position[] = [];
  const skipped: SkippedIdea[] = [];
  const openedPerDay = new Map<string, number>();
  const holding = new Map<string, Position>(); // desk|venue|market -> the position holding it

  const closePosition = (p: Position) => {
    // A position closes when every leg has a final result.
    let payout = 0;
    let latest = 0;
    for (const leg of p.legs) {
      const r = resolutions.get(key(leg.venue, leg.marketId)) ?? null;
      leg.outcome = r?.outcome ?? null;
      const per = r ? payoutPerContract(leg.side, r.outcome, r.settlementValue) : null;
      leg.payout = per === null ? null : round6(per * leg.contracts);
      if (leg.payout === null) return;
      payout += leg.payout;
      latest = Math.max(latest, (r!.resolvedAt ?? r!.seenAt).getTime());
    }
    p.status = "closed";
    p.payout = round6(payout);
    p.pnl = round6(payout - p.cost - p.fees);
    p.closedAt = new Date(latest);
  };

  const sortedIdeas = [...ideas.entries()].sort(
    (a, b) => a[1][0]!.madeAt.getTime() - b[1][0]!.madeAt.getTime() || a[1][0]!.id - b[1][0]!.id,
  );
  for (const [k, legs] of sortedIdeas) {
    const first = legs[0]!;
    const skip = (reason: SkipReason) =>
      skipped.push({ key: k, desk: first.desk, at: first.madeAt, callIds: legs.map((l) => l.id), reason });
    if (book.desks.length && !book.desks.includes(first.desk)) {
      skip("desk not in the book");
      continue;
    }
    if (book.categories.length && !legs.every((l) => book.categories.includes(l.category))) {
      skip("category not in the book");
      continue;
    }
    if (!book.includeNotTradableInMi && !legs.every((l) => l.tradableInMi)) {
      skip("not tradable in Michigan");
      continue;
    }
    // A position that has already closed by this moment no longer blocks its market.
    const stillHeld = legs.some((l) => {
      const p = holding.get(`${l.desk}|${key(l.venue, l.marketId)}`);
      return p !== undefined && (p.status === "open" || (p.closedAt !== null && p.closedAt.getTime() > first.madeAt.getTime()));
    });
    if (stillHeld) {
      skip("already holding this market");
      continue;
    }
    const day = etDay(first.madeAt);
    if ((openedPerDay.get(day) ?? 0) >= book.maxNewPerDay) {
      skip("daily limit reached");
      continue;
    }

    // Size the position from the depth recorded on the call(s): nothing newer.
    let posLegs: PositionLeg[] | null = null;
    if (legs.length === 1) {
      const fill = paperBuy(first.side, bookOf(first), first.feeTerms, {
        maxDollars: book.positionDollars,
        limitPrice: first.limitPrice ?? undefined,
      });
      if (fill.contracts > 0) {
        posLegs = [
          {
            callId: first.id, venue: first.venue, marketId: first.marketId, title: first.title, side: first.side,
            contracts: fill.contracts, avgPrice: fill.avgPrice, cost: fill.cost, fee: fill.fee, outcome: null, payout: null,
          },
        ];
      }
    } else if (legs.length === 2) {
      const [a, b] = legs as [LedgerCall, LedgerCall];
      const minEdge = typeof a.extra.minEdge === "number" ? a.extra.minEdge : GAP_RULES.minEdgePerContract;
      const gap = lockedGap(
        { side: a.side, book: bookOf(a), terms: a.feeTerms },
        { side: b.side, book: bookOf(b), terms: b.feeTerms },
        { maxDollars: book.positionDollars, minEdge },
      );
      if (gap) {
        posLegs = [
          {
            callId: a.id, venue: a.venue, marketId: a.marketId, title: a.title, side: a.side, contracts: gap.legA.contracts,
            avgPrice: gap.legA.avgPrice, cost: gap.legA.cost, fee: gap.legA.fee, outcome: null, payout: null,
          },
          {
            callId: b.id, venue: b.venue, marketId: b.marketId, title: b.title, side: b.side, contracts: gap.legB.contracts,
            avgPrice: gap.legB.avgPrice, cost: gap.legB.cost, fee: gap.legB.fee, outcome: null, payout: null,
          },
        ];
      }
    }
    if (!posLegs) {
      skip("no fill at this size");
      continue;
    }
    const p: Position = {
      key: k,
      desk: first.desk,
      openedAt: first.madeAt,
      day,
      category: first.category,
      legs: posLegs,
      cost: round6(posLegs.reduce((s, l) => s + l.cost, 0)),
      fees: round6(posLegs.reduce((s, l) => s + l.fee, 0)),
      status: "open",
      payout: null,
      pnl: null,
      closedAt: null,
    };
    closePosition(p);
    positions.push(p);
    openedPerDay.set(day, (openedPerDay.get(day) ?? 0) + 1);
    for (const l of legs) holding.set(`${l.desk}|${key(l.venue, l.marketId)}`, p);
  }

  // ---- 3. per-desk lines and the equity curve ----
  const deskNames = [...new Set(ledgerCalls.map((c) => c.desk))].sort();
  const desks: DeskLine[] = deskNames.map((desk) => {
    const cs = ledgerCalls.filter((c) => c.desk === desk);
    const scored = cs.filter((c) => c.score.scored);
    const unscored: Record<string, number> = {};
    let waiting = 0;
    for (const c of cs) {
      if (c.score.scored) continue;
      if (c.score.reason === "not resolved yet") waiting += 1;
      else unscored[c.score.reason] = (unscored[c.score.reason] ?? 0) + 1;
    }
    const ps = positions.filter((p) => p.desk === desk);
    const closed = ps.filter((p) => p.status === "closed");
    const ref = cs.filter((c) => c.referencePnl !== null);
    return {
      desk,
      baseline: isBaselineDesk(desk),
      calls: cs.length,
      repeats: cs.filter((c) => c.repeatOf !== null).length,
      scored: scored.length,
      unscored,
      waiting,
      brierOurs: mean(scored.map((c) => c.score.brierOurs!)),
      brierMarket: mean(scored.map((c) => c.score.brierMarket!)),
      logLossOurs: mean(scored.map((c) => c.score.logLossOurs!)),
      logLossMarket: mean(scored.map((c) => c.score.logLossMarket!)),
      beatMarket: scored.length ? scored.filter((c) => c.score.beatMarket).length / scored.length : null,
      refResolved: ref.length,
      refStaked: round6(ref.reduce((s, c) => s + c.fillCost + c.fillFee, 0)),
      refPnl: round6(ref.reduce((s, c) => s + (c.referencePnl ?? 0), 0)),
      positionsOpen: ps.length - closed.length,
      positionsClosed: closed.length,
      staked: round6(ps.reduce((s, p) => s + p.cost + p.fees, 0)),
      fees: round6(ps.reduce((s, p) => s + p.fees, 0)),
      pnl: round6(closed.reduce((s, p) => s + (p.pnl ?? 0), 0)),
    };
  });

  const closedSorted = positions
    .filter((p) => p.status === "closed")
    .sort((a, b) => a.closedAt!.getTime() - b.closedAt!.getTime());
  let running = 0;
  const equity: EquityPoint[] = closedSorted.map((p) => {
    running = round6(running + (p.pnl ?? 0));
    return { at: p.closedAt!, pnl: p.pnl ?? 0, cumulative: running, positionKey: p.key };
  });

  const benchmarks = deskNames.filter(isBaselineDesk).map((desk) => {
    const done = ledgerCalls
      .filter((c) => c.desk === desk && c.referencePnl !== null && c.resolution)
      .map((c) => ({ at: c.resolution!.resolvedAt ?? c.resolution!.seenAt, pnl: c.referencePnl!, key: `call-${c.id}` }))
      .sort((a, b) => a.at.getTime() - b.at.getTime());
    let sum = 0;
    return {
      desk,
      equity: done.map((d) => {
        sum = round6(sum + d.pnl);
        return { at: d.at, pnl: d.pnl, cumulative: sum, positionKey: d.key };
      }),
    };
  });

  return {
    asOf,
    book,
    calls: ledgerCalls,
    positions,
    skipped,
    desks,
    equity,
    benchmarks,
    totals: {
      calls: ledgerCalls.length,
      scored: ledgerCalls.filter((c) => c.score.scored).length,
      open: positions.filter((p) => p.status === "open").length,
      closed: closedSorted.length,
      pnl: running,
      fees: round6(positions.reduce((s, p) => s + p.fees, 0)),
      staked: round6(positions.reduce((s, p) => s + p.cost + p.fees, 0)),
    },
  };
}

/** The latest published result for each market that has a call. */
export async function loadResolutionsForCalls(): Promise<Map<string, ResolutionInfo>> {
  const rows = await q<{
    venue: string;
    market_id: string;
    outcome: ResolutionInfo["outcome"];
    settlement_value: string | null;
    resolved_at: Date | null;
    seen_at: Date;
    source: string;
  }>(
    `SELECT DISTINCT ON (r.venue, r.market_id) r.venue, r.market_id, r.outcome, r.settlement_value,
       r.resolved_at, r.seen_at, r.source
     FROM resolutions r
     WHERE EXISTS (SELECT 1 FROM calls c WHERE c.venue = r.venue AND c.market_id = r.market_id)
     ORDER BY r.venue, r.market_id, r.seen_at DESC, r.id DESC`,
  );
  const out = new Map<string, ResolutionInfo>();
  for (const r of rows) {
    out.set(key(r.venue, r.market_id), {
      outcome: r.outcome,
      settlementValue: r.settlement_value === null ? null : Number(r.settlement_value),
      resolvedAt: r.resolved_at,
      seenAt: r.seen_at,
      source: r.source,
    });
  }
  return out;
}

/** The one entry point for pages and exports. */
export async function buildLedger(): Promise<Ledger> {
  const [calls, resolutions, settings] = await Promise.all([loadCalls(), loadResolutionsForCalls(), getSettings()]);
  return computeLedger(calls, resolutions, settings.book);
}
