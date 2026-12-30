import { q } from "@/lib/db";
import { num } from "@/lib/num";
import { logLine } from "@/lib/log";
import type { Level } from "@/venues/types";
import { loadCalls, type CallRow } from "@/lib/calls";
import { getSettings, type BookSettings } from "@/lib/settings";
import { etDay } from "@/lib/time";
import { GAP_RULES, lockedGap } from "@/rules/gap";
import { paperBuy, type BookView } from "@/rules/fill";
import { payoutPerContract, scoreCall, type CallScore } from "@/rules/scoring";
import {
  MEASURE_RULES,
  calibrationBins,
  closingLineValue,
  entryPrice,
  exitValue,
  groupKeys,
  linkGroups,
  luckTest,
  sideMid,
  sideWon,
  takeProfitApplies,
  takeProfitResult,
  type CalBin,
  type ExitSnapshot,
  type ExitValue,
  type LuckCall,
  type LuckResult,
  type TakeProfit,
} from "@/rules/measures";
import { RULES_FROZEN } from "@/rules/version";
import { isBaselineDesk } from "@/desks/base/rules";

// THE LEDGER. Every page and every export reads this one computation, so the
// numbers can never disagree. It is a pure function of four things:
//   1. the calls as logged (never edited),
//   2. the results the venues published,
//   3. the prices this tool logged up to each market's close (for the closing
//      line only),
//   4. the paper-book settings.
// Scoring a call uses only numbers recorded on the call at the moment it was
// made, plus the published result. The closing price is a yardstick read after
// the fact; it never changes a call or its score. Changing the book settings
// re-runs the book; it never changes a call or its score either.

/** A two-sided price this tool logged. */
export interface PriceMark {
  yesMid: number;
  readAt: Date;
}

export interface MarketMarks {
  /** When trading ended: the earlier of the close time and the first published result. Null while open. */
  closedAt: Date | null;
  /** The last two-sided price logged at or before the close. */
  close: PriceMark | null;
  /** The latest two-sided price logged (for a market still open). */
  latest: PriceMark | null;
}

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
  /** For a scored call: did the side bought win? */
  hit: boolean | null;
  /** What our side cost on the call: the average fill, else the best ask. */
  entryPrice: number | null;
  /** The last two-sided YES midpoint logged before the market closed. */
  closeYesMid: number | null;
  closeReadAt: Date | null;
  /** Closing line value, dollars per contract: our side's closing midpoint minus what we paid. */
  clv: number | null;
  /** Why there is no closing line value; empty when there is one. */
  clvReason: string;
  /** For a market still open: our side's latest logged midpoint minus what we paid. Not final. */
  moveSoFar: number | null;
  latestYesMid: number | null;
  latestReadAt: Date | null;
  /** Calls in one group (one release, one event, or linked through them) share one coin in the luck test and one cap in the book. */
  luckGroup: string;
  /**
   * Our side's price now, for display only (never an input to any call or score):
   * what it paid out once settled, else the last two-sided midpoint before the
   * close, else the latest one while the market is open.
   */
  nowPrice: number | null;
  nowBasis: "settled" | "at close" | "latest" | null;
  nowAt: Date | null;
  /** nowPrice minus what our side cost on the call, dollars per contract, before fees. */
  pnlPerContract: number | null;
  /**
   * Selling the whole fill early, after the fact (never an input to a call, its
   * score or the book): at the highest and the lowest bid for our side logged
   * after the call and before the close. Null with no fill or no such price.
   */
  bestExit: ExitValue | null;
  worstExit: ExitValue | null;
  /** The take-profit rule applies: a first call with a fill bought below its threshold. */
  takeProfitApplies: boolean;
  /** The call under the take-profit rule, when our side's bid reached the threshold (a comparison only). */
  takeProfit: TakeProfit | null;
}

/** For one call: the logged prices with the highest and the lowest bid for our side, after the call and before the close. */
export interface ExitExtremes {
  best: ExitSnapshot | null;
  worst: ExitSnapshot | null;
  /** The first logged price where our side's bid reached the take-profit threshold. */
  takeProfit: ExitSnapshot | null;
}

/** One desk's calls under the take-profit rule against holding them, over calls with a published result. */
export interface TakeProfitLine {
  /** Calls the rule applies to whose result is published. */
  calls: number;
  /** Of those, how many reached the threshold and were sold. */
  triggered: number;
  /** Profit or loss under the rule, and holding the same calls to the result. */
  pnl: number;
  holdPnl: number;
  /** Calls sold under the rule whose market has no result yet. */
  soldWaiting: number;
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
  | "edge below the book's minimum"
  | "too many positions open"
  | "cap for one release or event reached"
  | "no fill at this size"
  | "not enough cash";

export interface Position {
  key: string;
  desk: string;
  openedAt: Date;
  day: string;
  category: string;
  legs: PositionLeg[];
  /** The release or event group(s) the position's calls belong to. */
  groups: string[];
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
  /** Scored calls whose side won, and their share. */
  hits: number;
  hitRate: number | null;
  /** Closing line value over the calls that have one (dollars per contract). */
  clvCalls: number;
  clvMean: number | null;
  /** Share of those calls where the market closed above what we paid. */
  clvBeat: number | null;
  /** The same yardstick so far, for calls on markets still open. Not final. */
  moveCalls: number;
  moveMean: number | null;
  calibration: { ours: CalBin[]; market: CalBin[] };
  halves: { earlier: HalfLine; later: HalfLine } | null;
  /** Null for the gap desk (a locked pair, not a bet on direction), the baselines, and desks with no results. */
  luck: LuckResult | null;
  luckNote: string;
  /** Null when the selling prices were not loaded for this page. */
  takeProfit: TakeProfitLine | null;
}

export interface HalfLine {
  calls: number;
  from: Date;
  to: Date;
  brierOurs: number | null;
  brierMarket: number | null;
  beatMarket: number | null;
  hitRate: number | null;
  refStaked: number;
  refPnl: number;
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
  totals: {
    calls: number;
    scored: number;
    open: number;
    closed: number;
    pnl: number;
    fees: number;
    staked: number;
    startingCash: number;
    /** Paper cash now: the start, plus settled payouts, less what open positions cost. */
    cash: number;
    /** Profit or loss on closed positions as a share of the starting cash. */
    returnOnStart: number | null;
  };
}

const key = (venue: string, marketId: string) => `${venue}|${marketId}`;
const round6 = (n: number) => Math.round(n * 1e6) / 1e6;
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const mean6 = (xs: number[]) => {
  const m = mean(xs);
  return m === null ? null : round6(m);
};

function bookOf(c: CallRow): BookView {
  return { yesBids: c.yesBids, yesAsks: c.yesAsks };
}

/** Pure: calls + published results + book settings (+ logged closing prices) -> the whole ledger. */
function takeProfitLine(cs: LedgerCall[]): TakeProfitLine {
  const done = cs.filter((c) => c.takeProfitApplies && c.referencePnl !== null);
  return {
    calls: done.length,
    triggered: done.filter((c) => c.takeProfit).length,
    pnl: round6(done.reduce((s, c) => s + (c.takeProfit?.pnl ?? c.referencePnl!), 0)),
    holdPnl: round6(done.reduce((s, c) => s + c.referencePnl!, 0)),
    soldWaiting: cs.filter((c) => c.takeProfit && c.referencePnl === null).length,
  };
}

export function computeLedger(
  calls: CallRow[],
  resolutions: Map<string, ResolutionInfo>,
  book: BookSettings,
  asOf: Date = new Date(),
  marks: Map<string, MarketMarks> = new Map(),
  exits: Map<number, ExitExtremes> | null = null,
): Ledger {
  const ordered = [...calls].sort((a, b) => a.madeAt.getTime() - b.madeAt.getTime() || a.id - b.id);
  const repeatCount = new Map<number, number>();
  for (const c of ordered) if (c.repeatOf !== null) repeatCount.set(c.repeatOf, (repeatCount.get(c.repeatOf) ?? 0) + 1);

  // Calls that rise and fall together (one release, one event): used by the luck test and the book's cap.
  const groupOf = linkGroups(ordered.map((c) => ({ id: c.id, keys: groupKeys(c) })));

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

    // The closing line: a yardstick read after the fact, never an input to the call.
    const entry = entryPrice(c);
    const mk = marks.get(key(c.venue, c.marketId)) ?? null;
    let clv: number | null = null;
    let clvReason = "";
    let moveSoFar: number | null = null;
    if (c.repeatOf !== null) clvReason = "repeat";
    else if (entry === null) clvReason = "nothing to buy at the call";
    else if (!mk || mk.closedAt === null) {
      clvReason = "market still open";
      if (mk?.latest) moveSoFar = round6(sideMid(c.side, mk.latest.yesMid) - entry);
    } else if (!mk.close) clvReason = "no two-sided price logged before the close";
    else clv = closingLineValue(c.side, entry, mk.close.yesMid);

    // Where our side stands now (display only).
    let nowPrice: number | null = null;
    let nowBasis: LedgerCall["nowBasis"] = null;
    let nowAt: Date | null = null;
    const settled = resolution ? payoutPerContract(c.side, resolution.outcome, resolution.settlementValue) : null;
    if (settled !== null) {
      nowPrice = settled;
      nowBasis = "settled";
      nowAt = resolution!.resolvedAt ?? resolution!.seenAt;
    } else if (mk?.closedAt && mk.close) {
      nowPrice = round6(sideMid(c.side, mk.close.yesMid));
      nowBasis = "at close";
      nowAt = mk.close.readAt;
    } else if (mk?.latest && !mk.closedAt) {
      nowPrice = round6(sideMid(c.side, mk.latest.yesMid));
      nowBasis = "latest";
      nowAt = mk.latest.readAt;
    }
    const pnlPerContract = nowPrice !== null && entry !== null ? round6(nowPrice - entry) : null;

    // Selling early: a yardstick read after the fact.
    const ex = c.repeatOf === null && c.fillPossible ? exits?.get(c.id) : undefined;
    const exitCall = { side: c.side, fillContracts: c.fillContracts, fillCost: c.fillCost, fillFee: c.fillFee, feeTerms: c.feeTerms, entryPrice: entry };
    const bestExit = ex?.best ? exitValue(exitCall, ex.best) : null;
    const worstExit = ex?.worst ? exitValue(exitCall, ex.worst) : null;
    // Not for the gap desk: its legs are one locked pair, not bets to sell one at a time.
    const tpApplies = c.repeatOf === null && c.fillPossible && c.desk !== "gap" && takeProfitApplies(exitCall);
    const takeProfit = tpApplies ? takeProfitResult(exitCall, ex?.takeProfit ?? null, settled) : null;

    return {
      ...c,
      resolution,
      score,
      repeats: repeatCount.get(c.id) ?? 0,
      trial: !RULES_FROZEN,
      referencePnl,
      hit: score.scored && score.y !== null ? sideWon(c.side, score.y) : null,
      entryPrice: entry,
      closeYesMid: mk?.closedAt ? (mk.close?.yesMid ?? null) : null,
      closeReadAt: mk?.closedAt ? (mk.close?.readAt ?? null) : null,
      clv,
      clvReason,
      moveSoFar,
      latestYesMid: mk?.latest?.yesMid ?? null,
      latestReadAt: mk?.latest?.readAt ?? null,
      luckGroup: groupOf.get(c.id)!,
      nowPrice,
      nowBasis,
      nowAt,
      pnlPerContract,
      bestExit,
      worstExit,
      takeProfitApplies: tpApplies,
      takeProfit,
    };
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
  // Paper cash: spent when a position opens, paid back when it settles, never before.
  let cash = book.startingCash;
  const payouts: { at: number; amount: number }[] = [];
  for (const [k, legs] of sortedIdeas) {
    const first = legs[0]!;
    const t = first.madeAt.getTime();
    for (let i = payouts.length - 1; i >= 0; i--) {
      if (payouts[i]!.at <= t) {
        cash = round6(cash + payouts[i]!.amount);
        payouts.splice(i, 1);
      }
    }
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
    const edge = Math.min(...legs.map((l) => l.edgeAfterFees ?? Number.NEGATIVE_INFINITY));
    if (book.minEdge > 0 && !(edge >= book.minEdge - 1e-9)) {
      skip("edge below the book's minimum");
      continue;
    }
    if (book.maxOpen > 0) {
      const openNow = positions.filter((p) => p.closedAt === null || p.closedAt.getTime() > t).length;
      if (openNow >= book.maxOpen) {
        skip("too many positions open");
        continue;
      }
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
    const outlay = round6(posLegs.reduce((s, l) => s + l.cost + l.fee, 0));
    const groups = [...new Set(legs.map((l) => l.luckGroup))];
    if (book.maxPerRelease > 0) {
      const over = groups.some((g) => {
        const atRisk = positions
          .filter((p) => p.groups.includes(g) && (p.closedAt === null || p.closedAt.getTime() > t))
          .reduce((s, p) => s + p.cost + p.fees, 0);
        return atRisk + outlay > book.maxPerRelease + 1e-9;
      });
      if (over) {
        skip("cap for one release or event reached");
        continue;
      }
    }
    if (outlay > cash + 1e-9) {
      skip("not enough cash");
      continue;
    }
    const p: Position = {
      key: k,
      desk: first.desk,
      openedAt: first.madeAt,
      day,
      category: first.category,
      legs: posLegs,
      groups,
      cost: round6(posLegs.reduce((s, l) => s + l.cost, 0)),
      fees: round6(posLegs.reduce((s, l) => s + l.fee, 0)),
      status: "open",
      payout: null,
      pnl: null,
      closedAt: null,
    };
    closePosition(p);
    positions.push(p);
    cash = round6(cash - outlay);
    if (p.status === "closed" && p.payout !== null && p.closedAt) payouts.push({ at: p.closedAt.getTime(), amount: p.payout });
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
    const hits = scored.filter((c) => c.hit).length;
    const withClv = cs.filter((c) => c.clv !== null);
    const withMove = cs.filter((c) => c.moveSoFar !== null);
    const half = (xs: LedgerCall[]): HalfLine => {
      const r = xs.filter((c) => c.referencePnl !== null);
      return {
        calls: xs.length,
        from: xs[0]!.madeAt,
        to: xs[xs.length - 1]!.madeAt,
        brierOurs: mean(xs.map((c) => c.score.brierOurs!)),
        brierMarket: mean(xs.map((c) => c.score.brierMarket!)),
        beatMarket: xs.filter((c) => c.score.beatMarket).length / xs.length,
        hitRate: xs.filter((c) => c.hit).length / xs.length,
        refStaked: round6(r.reduce((s, c) => s + c.fillCost + c.fillFee, 0)),
        refPnl: round6(r.reduce((s, c) => s + (c.referencePnl ?? 0), 0)),
      };
    };
    const mid = Math.floor(scored.length / 2);
    let luck: LuckResult | null = null;
    let luckNote = "";
    if (desk === "gap") luckNote = "not a bet on direction: each idea is a locked pair across two venues";
    else if (isBaselineDesk(desk)) luckNote = "a baseline";
    else {
      const luckCalls: LuckCall[] = scored
        .filter((c) => c.referencePnl !== null && c.resolution)
        .map((c) => {
          const other = c.side === "yes" ? "no" : "yes";
          const staked = round6(c.fillCost + c.fillFee);
          const fill = paperBuy(other, bookOf(c), c.feeTerms, { maxDollars: staked });
          const pay = payoutPerContract(other, c.resolution!.outcome, c.resolution!.settlementValue) ?? 0;
          return {
            group: c.luckGroup,
            pnl: c.referencePnl!,
            staked,
            otherPnl: round6(fill.contracts * pay - fill.cost - fill.fee),
            otherStaked: round6(fill.cost + fill.fee),
          };
        });
      luck = luckTest(luckCalls, `${desk}|${scored.map((c) => c.id).join(",")}`);
      if (!luck) luckNote = "no results yet";
    }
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
      hits,
      hitRate: scored.length ? hits / scored.length : null,
      clvCalls: withClv.length,
      clvMean: mean6(withClv.map((c) => c.clv!)),
      clvBeat: withClv.length ? withClv.filter((c) => c.clv! > 0).length / withClv.length : null,
      moveCalls: withMove.length,
      moveMean: mean6(withMove.map((c) => c.moveSoFar!)),
      calibration: {
        ours: calibrationBins(scored.map((c) => ({ p: c.ourProbYes, y: c.score.y! }))),
        market: calibrationBins(scored.map((c) => ({ p: c.yesMid!, y: c.score.y! }))),
      },
      halves:
        scored.length >= MEASURE_RULES.halves.minCalls ? { earlier: half(scored.slice(0, mid)), later: half(scored.slice(mid)) } : null,
      luck,
      luckNote,
      takeProfit: exits === null ? null : takeProfitLine(cs),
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
      startingCash: book.startingCash,
      cash: round6(
        book.startingCash +
          running -
          positions.filter((p) => p.status === "open").reduce((s, p) => s + p.cost + p.fees, 0),
      ),
      returnOnStart: book.startingCash > 0 ? running / book.startingCash : null,
    },
  };
}

/**
 * For every market with a call: when trading ended (if it has), the last
 * two-sided price this tool logged before that, and the latest one. Only the
 * tool's own logged snapshots are used.
 */
/** A closing price is kept this long after the close at the earliest: a price is written a few minutes after it is read. */
const CLOSE_MARK_SETTLED = "interval '1 hour'";

export async function loadMarks(asOf: Date = new Date()): Promise<Map<string, MarketMarks>> {
  const rows = await q<{
    venue: string;
    market_id: string;
    end_at: Date | null;
    yes_bid: string | null;
    yes_ask: string | null;
    read_at: Date | null;
    keep: boolean;
    end_key: string | null;
    read_key: string | null;
    snapshot_id: string | null;
  }>(
    `WITH mk AS (SELECT DISTINCT venue, market_id FROM calls),
     ends AS (
       SELECT mk.venue, mk.market_id, LEAST(m.close_time, r.first_seen) AS end_at
       FROM mk
       LEFT JOIN markets m ON m.venue = mk.venue AND m.market_id = mk.market_id
       LEFT JOIN LATERAL (
         SELECT min(seen_at) AS first_seen FROM resolutions r
         WHERE r.venue = mk.venue AND r.market_id = mk.market_id
       ) r ON true
     )
     SELECT e.venue, e.market_id, e.end_at,
       CASE WHEN k.venue IS NULL THEN s.yes_bid ELSE k.yes_bid END AS yes_bid,
       CASE WHEN k.venue IS NULL THEN s.yes_ask ELSE k.yes_ask END AS yes_ask,
       CASE WHEN k.venue IS NULL THEN s.read_at ELSE k.read_at END AS read_at,
       (k.venue IS NULL AND e.end_at <= $1::timestamptz AND e.end_at < now() - ${CLOSE_MARK_SETTLED}) IS TRUE AS keep,
       e.end_at::text AS end_key, s.read_at::text AS read_key, s.id AS snapshot_id
     FROM ends e
     -- Already looked up, for exactly this end of trading.
     LEFT JOIN close_marks k ON k.venue = e.venue AND k.market_id = e.market_id AND k.end_at = e.end_at AND e.end_at <= $1::timestamptz
     LEFT JOIN LATERAL (
       SELECT id, yes_bid, yes_ask, read_at FROM price_snapshots s
       WHERE k.venue IS NULL AND s.venue = e.venue AND s.market_id = e.market_id
         AND s.read_at <= LEAST(COALESCE(e.end_at, $1::timestamptz), $1::timestamptz)
         AND s.yes_bid > 0 AND s.yes_ask < 1 AND s.yes_ask >= s.yes_bid
       ORDER BY s.read_at DESC
       LIMIT 1
     ) s ON true`,
    [asOf],
  );
  const out = new Map<string, MarketMarks>();
  for (const r of rows) {
    const mark: PriceMark | null =
      r.read_at && r.yes_bid !== null && r.yes_ask !== null
        ? { yesMid: Math.round(((Number(r.yes_bid) + Number(r.yes_ask)) / 2) * 1e4) / 1e4, readAt: r.read_at }
        : null;
    const closed = r.end_at !== null && r.end_at.getTime() <= asOf.getTime();
    out.set(key(r.venue, r.market_id), { closedAt: closed ? r.end_at : null, close: closed ? mark : null, latest: mark });
  }
  const keep = rows.filter((r) => r.keep);
  if (keep.length) {
    await q(
      `INSERT INTO close_marks (venue, market_id, end_at, snapshot_id, yes_bid, yes_ask, read_at)
       SELECT * FROM unnest($1::text[], $2::text[], $3::timestamptz[], $4::bigint[], $5::numeric[], $6::numeric[], $7::timestamptz[])
       ON CONFLICT (venue, market_id) DO UPDATE SET end_at = EXCLUDED.end_at, snapshot_id = EXCLUDED.snapshot_id,
         yes_bid = EXCLUDED.yes_bid, yes_ask = EXCLUDED.yes_ask, read_at = EXCLUDED.read_at, computed_at = now()`,
      [keep.map((r) => r.venue), keep.map((r) => r.market_id), keep.map((r) => r.end_key), keep.map((r) => r.snapshot_id), keep.map((r) => r.yes_bid), keep.map((r) => r.yes_ask), keep.map((r) => r.read_key)],
    );
  }
  return out;
}

/**
 * The end of each call's window for selling early: the earliest of the
 * market's close time (as for the closing line), its first published result and `asOf`.
 */
const EXIT_WINDOW = `
  SELECT c.id, c.venue, c.market_id, c.side, c.made_at,
    LEAST(COALESCE(m.close_time, 'infinity'::timestamptz), COALESCE(r.first_seen, 'infinity'::timestamptz), $1::timestamptz) AS end_at
  FROM calls c
  LEFT JOIN markets m ON m.venue = c.venue AND m.market_id = c.market_id
  LEFT JOIN LATERAL (
    SELECT min(seen_at) AS first_seen FROM resolutions r WHERE r.venue = c.venue AND r.market_id = c.market_id
  ) r ON true
  WHERE c.repeat_of IS NULL AND c.fill_possible`;

/** Our side's bid in a snapshot row, as SQL (null when there is none). */
const SIDE_BID_SQL = `(CASE WHEN w.side = 'yes' THEN s.yes_bid ELSE 1 - s.yes_ask END)`;

interface ExitRow {
  id: string;
  read_at: Date | null;
  yes_bid: string | null;
  yes_ask: string | null;
  yes_bids: Level[] | null;
  yes_asks: Level[] | null;
}

const toExitSnapshot = (r: ExitRow): ExitSnapshot | null =>
  r.read_at
    ? { readAt: new Date(r.read_at), yesBid: num(r.yes_bid), yesAsk: num(r.yes_ask), yesBids: r.yes_bids, yesAsks: r.yes_asks }
    : null;

/** For every first call with a fill: its best and worst logged moment to sell, after the call and before the close. */
export async function loadExitExtremes(asOf: Date = new Date()): Promise<Map<number, ExitExtremes>> {
  const tpAt = MEASURE_RULES.takeProfit.at;
  const out = new Map<number, ExitExtremes>();
  const revive = (x: ExitSnapshot | null): ExitSnapshot | null => (x ? { ...x, readAt: new Date(x.readAt) } : null);
  const cached = await q<{
    call_id: string;
    best: ExitSnapshot | null;
    worst: ExitSnapshot | null;
    take_profit: ExitSnapshot | null;
    final: boolean;
  }>(`SELECT call_id, best, worst, take_profit, final FROM exit_cache WHERE take_profit_at = $1`, [tpAt]);
  // Calls whose window has ended: their moments can no longer change.
  // Calls on markets still open: their moments so far, combined below with any later snapshot.
  const sofar = new Map<number, ExitExtremes>();
  for (const r of cached) {
    const e = { best: revive(r.best), worst: revive(r.worst), takeProfit: revive(r.take_profit) };
    if (r.final) out.set(Number(r.call_id), e);
    else sofar.set(Number(r.call_id), e);
  }

  // The rest are read from the snapshots, only after what the cache already covers.
  // "best"/"worst": the highest and lowest bid (earliest on a tie); "tp": the first price at or above the take-profit threshold.
  const todo = `
    SELECT w0.*, GREATEST(w0.made_at, COALESCE(x.through, w0.made_at)) AS from_at
    FROM (${EXIT_WINDOW} AND NOT EXISTS (SELECT 1 FROM exit_cache f WHERE f.call_id = c.id AND f.take_profit_at = $2 AND f.final)) w0
    LEFT JOIN exit_cache x ON x.call_id = w0.id AND x.take_profit_at = $2`;
  const pick = (which: "best" | "worst" | "tp") =>
    q<ExitRow & { end_at: Date; side: "yes" | "no" }>(
      `WITH w AS (${todo})
       SELECT w.id, w.end_at, w.side, s.read_at, s.yes_bid, s.yes_ask, s.yes_bids, s.yes_asks
       FROM w
       LEFT JOIN LATERAL (
         SELECT s.read_at, s.yes_bid, s.yes_ask, s.yes_bids, s.yes_asks
         FROM price_snapshots s
         WHERE s.venue = w.venue AND s.market_id = w.market_id
           AND s.read_at > w.from_at AND s.read_at <= w.end_at
           AND ${SIDE_BID_SQL} > 0 AND ${SIDE_BID_SQL} < 1
           ${which === "tp" ? `AND ${SIDE_BID_SQL} >= $2` : ""}
         ORDER BY ${which === "tp" ? "" : `${SIDE_BID_SQL} ${which === "best" ? "DESC" : "ASC"}, `}s.read_at ASC
         LIMIT 1
       ) s ON true`,
      [asOf, tpAt],
    );
  const t0 = Date.now();
  const [best, worst, tp] = await Promise.all([pick("best"), pick("worst"), pick("tp")]);
  const sideOf = new Map<number, "yes" | "no">();
  const endOf = new Map<number, number>();
  for (const r of best) {
    sideOf.set(Number(r.id), r.side);
    endOf.set(Number(r.id), new Date(r.end_at).getTime());
  }
  const bidOf = (id: number, x: ExitSnapshot) => (sideOf.get(id) === "yes" ? x.yesBid : x.yesAsk === null ? null : 1 - x.yesAsk) ?? 0;
  const fresh = new Map<number, ExitExtremes>();
  const get = (id: number) => {
    let e = fresh.get(id);
    if (!e) {
      const prior = sofar.get(id);
      e = prior ? { ...prior } : { best: null, worst: null, takeProfit: null };
      fresh.set(id, e);
    }
    return e;
  };
  // A later snapshot replaces the one so far only when strictly better (or worse): earliest on a tie, as one full read gives.
  for (const r of best) {
    const id = Number(r.id);
    const e = get(id);
    const x = toExitSnapshot(r);
    if (x && (!e.best || bidOf(id, x) > bidOf(id, e.best))) e.best = x;
  }
  for (const r of worst) {
    const id = Number(r.id);
    const e = get(id);
    const x = toExitSnapshot(r);
    if (x && (!e.worst || bidOf(id, x) < bidOf(id, e.worst))) e.worst = x;
  }
  for (const r of tp) {
    const id = Number(r.id);
    const e = get(id);
    const x = toExitSnapshot(r);
    if (x && !e.takeProfit) e.takeProfit = x;
  }
  for (const [id, e] of fresh) out.set(id, e);

  // Keep every one: ended ones for good, open ones up to a little before now (a snapshot is
  // written a few minutes after it is read, so the next read looks again at the last stretch).
  const through = new Date(asOf.getTime() - EXIT_CACHE_OVERLAP_MS);
  const keep = [...fresh].map(([id, e]) => ({ id, e, final: (endOf.get(id) ?? asOf.getTime()) < asOf.getTime() }));
  if (keep.length) {
    await q(
      `INSERT INTO exit_cache (call_id, take_profit_at, best, worst, take_profit, final, through)
       SELECT x.id, $1, x.best, x.worst, x.tp, x.final, CASE WHEN x.final THEN NULL ELSE $7::timestamptz END
       FROM unnest($2::bigint[], $3::jsonb[], $4::jsonb[], $5::jsonb[], $6::boolean[]) AS x(id, best, worst, tp, final)
       ON CONFLICT (call_id) DO UPDATE SET take_profit_at = EXCLUDED.take_profit_at, best = EXCLUDED.best,
         worst = EXCLUDED.worst, take_profit = EXCLUDED.take_profit, final = EXCLUDED.final, through = EXCLUDED.through,
         computed_at = now()`,
      [
        tpAt,
        keep.map((k) => k.id),
        keep.map((k) => (k.e.best ? JSON.stringify(k.e.best) : null)),
        keep.map((k) => (k.e.worst ? JSON.stringify(k.e.worst) : null)),
        keep.map((k) => (k.e.takeProfit ? JSON.stringify(k.e.takeProfit) : null)),
        keep.map((k) => k.final),
        through,
      ],
    );
  }
  logLine({
    exitLoader: { calls: out.size, final: out.size - fresh.size, read: fresh.size, keptFinal: keep.filter((k) => k.final).length, ms: Date.now() - t0 },
  });
  return out;
}

/** How far back the next read looks again, past what the cache says it covers. */
const EXIT_CACHE_OVERLAP_MS = 15 * 60_000;

/** Every logged price for one call's market after the call and before the close, oldest first (for the call's own page). */
export async function loadExitSnapshots(callId: number, asOf: Date = new Date()): Promise<ExitSnapshot[]> {
  const rows = await q<ExitRow>(
    `WITH w AS (${EXIT_WINDOW} AND c.id = $2)
     SELECT w.id, s.read_at, s.yes_bid, s.yes_ask, s.yes_bids, s.yes_asks
     FROM w JOIN price_snapshots s ON s.venue = w.venue AND s.market_id = w.market_id
       AND s.read_at > w.made_at AND s.read_at <= w.end_at
     ORDER BY s.read_at ASC`,
    [asOf, callId],
  );
  return rows.map(toExitSnapshot).filter((x): x is ExitSnapshot => x !== null);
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
export async function buildLedger(opts: { exits?: boolean } = {}): Promise<Ledger> {
  const asOf = new Date();
  const [calls, resolutions, settings, marks, exits] = await Promise.all([
    loadCalls(),
    loadResolutionsForCalls(),
    getSettings(),
    loadMarks(asOf),
    // Selling early is shown only where it is read (Calls, a call's page, the ledger export).
    opts.exits ? loadExitExtremes(asOf) : Promise.resolve(null),
  ]);
  return computeLedger(calls, resolutions, settings.book, asOf, marks, exits);
}
