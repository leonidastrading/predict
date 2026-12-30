// RULES: the measures on the Scoreboard beyond each call's own score
// (scoring.ts): hit rate, calibration, closing line value, the earlier and
// later halves, and the luck test.
//
// Like the score, each one uses only numbers recorded on the call at the
// moment it was made, the venue's published result and, for the closing line,
// prices this tool logged before the market closed. A later price is used only
// as a yardstick after the fact: it never changes a call, its probability or
// its score.

import type { FeeTerms } from "@/rules/fees";
import { orderFee } from "@/rules/fees";
import { paperSell, type Side } from "@/rules/fill";
import { etDay } from "@/lib/time";
import type { Level } from "@/venues/types";

export const MEASURE_RULES = {
  hitRate: "share of scored calls whose side won",
  calibration: {
    bins: 10,
    what: "our YES probability against how often YES happened; the market's price on the same calls is binned the same way beside it",
  },
  closingLine: {
    what: "our side's midpoint in the last two-sided price this tool logged before the market closed, minus the average price paid on the call (the best ask when no fill was possible); fees are not included",
    close: "the earlier of the market's close time and the first published result",
  },
  halves: { what: "a desk's scored calls in time order, split into the earlier and the later half", minCalls: 4 },
  luckTest: {
    what: "how often random sides on the same calls, at the prices and depth logged on them, did at least as well as the desk's own sides (profit or loss per dollar staked, after fees)",
    tries: 2000,
    minGroups: 8,
    unlikelyBelow: 0.05,
    groups: "calls that rise and fall together share one coin: calls on the same release (data desks), station and day (weather) or event are one group, and so are calls linked through any of these",
  },
  earlyExit: {
    what: "for a call with a paper fill, what selling the whole fill would have brought at each price this tool logged after the call and before the market closed: the fill sold into our side's bids shown, best first, after the buying and the selling fee",
    best: "the logged moment with the highest bid for our side (the earliest one on a tie); worst: the lowest",
    noDepth: "a price read from a venue's market list shows no depth: the whole fill is counted as sold at the best bid",
    use: "a yardstick known only afterwards: it never changes a call, its score or the paper book, which holds every call to its result",
  },
  takeProfit: {
    /** Our side's best bid at or above this, in dollars a contract (owner's decision, Dec 6, 2026). */
    at: 0.89,
    rule: "a rule set before any result: at the first price logged after the call and before the close where our side's best bid is 89¢ or more, sell the whole paper fill into the bids shown, best first, after the selling fee; whatever the bids shown cannot take is held to the result",
    onlyBelow: "only for first calls with a paper fill bought below 89¢ a contract",
    noDepth: "a price read from a venue's market list shows no depth: the whole fill is counted as sold at the best bid",
    compare: "against holding the same calls to their result, over the calls whose result is published",
    use: "a comparison only: it never changes a call, its score or the paper book, which holds every call to its result",
  },
} as const;

/** True when the side bought won. */
export function sideWon(side: Side, y: 0 | 1): boolean {
  return side === "yes" ? y === 1 : y === 0;
}

const r4 = (n: number) => Math.round(n * 1e4) / 1e4;

// ---------- calibration ----------

export interface CalBin {
  lo: number;
  hi: number;
  n: number;
  meanForecast: number;
  observed: number;
}

/** Equal-width bins of a YES probability against how often YES happened. Empty bins are left out. */
export function calibrationBins(points: { p: number; y: 0 | 1 }[], bins: number = MEASURE_RULES.calibration.bins): CalBin[] {
  const acc = Array.from({ length: bins }, () => ({ n: 0, sumP: 0, sumY: 0 }));
  for (const { p, y } of points) {
    const i = Math.min(bins - 1, Math.max(0, Math.floor(p * bins + 1e-9)));
    const a = acc[i]!;
    a.n += 1;
    a.sumP += p;
    a.sumY += y;
  }
  const out: CalBin[] = [];
  acc.forEach((a, i) => {
    if (a.n === 0) return;
    out.push({ lo: r4(i / bins), hi: r4((i + 1) / bins), n: a.n, meanForecast: r4(a.sumP / a.n), observed: r4(a.sumY / a.n) });
  });
  return out;
}

// ---------- closing line ----------

/** The price paid for our side: the average fill on the call, else the side's best ask in the call's snapshot. */
export function entryPrice(c: { side: Side; fillAvgPrice: number | null; yesBid: number | null; yesAsk: number | null }): number | null {
  if (c.fillAvgPrice !== null) return c.fillAvgPrice;
  if (c.side === "yes") return c.yesAsk;
  return c.yesBid === null ? null : r4(1 - c.yesBid);
}

/** Our side's value at a YES midpoint. */
export function sideMid(side: Side, yesMid: number): number {
  return side === "yes" ? yesMid : r4(1 - yesMid);
}

/** Dollars per contract: positive means the market closed above what we paid for our side. */
export function closingLineValue(side: Side, entry: number, closeYesMid: number): number {
  return r4(sideMid(side, closeYesMid) - entry);
}

// ---------- luck test ----------

export interface LuckCall {
  /** Calls in one group rise and fall together; they share one coin. */
  group: string;
  /** Our side, at the fill logged on the call, after fees. */
  pnl: number;
  staked: number;
  /** The other side of the same call, bought with the same money from the same logged book. */
  otherPnl: number;
  otherStaked: number;
}

export interface LuckResult {
  calls: number;
  groups: number;
  /** Profit or loss per dollar staked on the desk's own sides. */
  ourReturn: number;
  tries: number;
  /** Share of tries in which random sides did at least as well. */
  share: number;
  verdict: "too few separate events to tell" | "unlikely to be luck alone" | "could well be luck";
}

/** A small, fast, seeded generator so the page and the export always agree. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function seedFrom(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * Would random sides on the same calls have done as well? Each group of calls
 * gets one coin: heads keeps the desk's sides on every call in the group, tails
 * takes the other side on all of them. Grouping stops a single release, with
 * forty rungs that all moved together, from looking like forty lucky guesses.
 */
export function luckTest(calls: LuckCall[], seedText: string, rules = MEASURE_RULES.luckTest): LuckResult | null {
  const staked = calls.reduce((s, c) => s + c.staked, 0);
  if (calls.length === 0 || staked <= 0) return null;
  const ourReturn = calls.reduce((s, c) => s + c.pnl, 0) / staked;
  const byGroup = new Map<string, { p: number; s: number; op: number; os: number }>();
  for (const c of calls) {
    const g = byGroup.get(c.group) ?? { p: 0, s: 0, op: 0, os: 0 };
    g.p += c.pnl;
    g.s += c.staked;
    g.op += c.otherPnl;
    g.os += c.otherStaked;
    byGroup.set(c.group, g);
  }
  const groups = [...byGroup.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([, g]) => g);
  const rand = mulberry32(seedFrom(seedText));
  let atLeast = 0;
  for (let t = 0; t < rules.tries; t++) {
    let p = 0;
    let s = 0;
    for (const g of groups) {
      if (rand() < 0.5) {
        p += g.p;
        s += g.s;
      } else {
        p += g.op;
        s += g.os;
      }
    }
    const r = s > 0 ? p / s : 0;
    if (r >= ourReturn - 1e-12) atLeast += 1;
  }
  const pValue = (atLeast + 1) / (rules.tries + 1);
  const verdict: LuckResult["verdict"] =
    groups.length < rules.minGroups
      ? "too few separate events to tell"
      : pValue < rules.unlikelyBelow
        ? "unlikely to be luck alone"
        : "could well be luck";
  return { calls: calls.length, groups: groups.length, ourReturn: r4(ourReturn), tries: rules.tries, share: r4(atLeast / rules.tries), verdict };
}

/**
 * The keys that tie a call to others that rise and fall with it: always its
 * event, plus its release (data desks) or its station and day (weather).
 */
export function groupKeys(c: { venue: string; marketId: string; eventId: string | null; extra: Record<string, unknown> }): string[] {
  const e = c.extra;
  const keys = [`event ${c.venue}:${c.eventId ?? c.marketId}`];
  if (typeof e.releaseDay === "string" && e.releaseDay) keys.push(`release ${e.releaseDay}`);
  if (typeof e.station === "string" && typeof e.day === "string") keys.push(`station ${e.station} on ${e.day}`);
  return keys;
}

/**
 * Calls that share any key (the same release, or the same event) are one
 * group, and so are calls linked through a chain of shared keys. The group is
 * named after its release, or its station and day, when it has one.
 */
export function linkGroups(items: { id: number; keys: string[] }[]): Map<number, string> {
  const parent = new Map<string, string>();
  const find = (k: string): string => {
    let r = k;
    while (parent.get(r) !== r) r = parent.get(r)!;
    let x = k;
    while (parent.get(x) !== r) {
      const next = parent.get(x)!;
      parent.set(x, r);
      x = next;
    }
    return r;
  };
  for (const it of items) for (const k of it.keys) if (!parent.has(k)) parent.set(k, k);
  for (const it of items) {
    for (const k of it.keys.slice(1)) {
      const a = find(it.keys[0]!);
      const b = find(k);
      if (a !== b) parent.set(a < b ? b : a, a < b ? a : b);
    }
  }
  const members = new Map<string, string[]>();
  for (const k of parent.keys()) {
    const r = find(k);
    members.set(r, [...(members.get(r) ?? []), k]);
  }
  const label = new Map<string, string>();
  for (const [r, ks] of members) {
    const sorted = [...ks].sort();
    label.set(r, sorted.find((k) => k.startsWith("release ")) ?? sorted.find((k) => k.startsWith("station ")) ?? sorted[0]!);
  }
  return new Map(items.map((it) => [it.id, label.get(find(it.keys[0]!))!]));
}

// ---------- selling early (after the fact) ----------

/** One logged price, as the early-exit measure reads it. */
export interface ExitSnapshot {
  readAt: Date;
  yesBid: number | null;
  yesAsk: number | null;
  /** Depth, best first; null or empty when the read showed none (a market-list price). */
  yesBids: Level[] | null;
  yesAsks: Level[] | null;
}

export interface ExitCall {
  side: Side;
  fillContracts: number;
  fillCost: number;
  fillFee: number;
  feeTerms: FeeTerms;
  entryPrice: number | null;
}

export interface ExitValue {
  at: Date;
  /** Our side's best bid then. */
  bid: number;
  /** The best bid minus what we paid, per contract, before fees. */
  perContract: number;
  /** Contracts the bids shown could take. */
  sold: number;
  wanted: number;
  /** False when the price showed no depth (the whole fill is counted at the best bid). */
  depthKnown: boolean;
  /** Dollars made or lost on the contracts that could be sold, after the buying and selling fees. */
  pnl: number;
}

/** Our side's best bid in a logged price, or null when there is none to sell into. */
export function sideBid(side: Side, s: { yesBid: number | null; yesAsk: number | null }): number | null {
  const b = side === "yes" ? s.yesBid : s.yesAsk === null ? null : r4(1 - s.yesAsk);
  return b !== null && b > 0 && b < 1 ? b : null;
}

/** What selling the whole fill into one logged price would have made or lost. Null when nothing could be sold. */
export function exitValue(c: ExitCall, s: ExitSnapshot): ExitValue | null {
  if (c.fillContracts <= 0 || c.entryPrice === null) return null;
  const bid = sideBid(c.side, s);
  if (bid === null) return null;
  const depthKnown = (s.yesBids?.length ?? 0) > 0 || (s.yesAsks?.length ?? 0) > 0;
  let sold: number;
  let proceeds: number;
  let fee: number;
  if (depthKnown) {
    const sale = paperSell(c.side, { yesBids: s.yesBids ?? [], yesAsks: s.yesAsks ?? [] }, c.feeTerms, c.fillContracts);
    sold = sale.sold;
    proceeds = sale.proceeds;
    fee = sale.fee;
  } else {
    sold = c.fillContracts;
    proceeds = bid * sold;
    fee = c.feeTerms.usable && c.feeTerms.theta !== null ? orderFee(c.feeTerms, [{ price: bid, qty: sold }]).total : 0;
  }
  if (sold <= 0) return null;
  const costShare = ((c.fillCost + c.fillFee) * sold) / c.fillContracts;
  return {
    at: s.readAt,
    bid,
    perContract: r4(bid - c.entryPrice),
    sold,
    wanted: c.fillContracts,
    depthKnown,
    pnl: Math.round((proceeds - fee - costShare) * 100) / 100,
  };
}

export interface ExitDay {
  /** The day in Eastern Time, YYYY-MM-DD. */
  day: string;
  high: ExitValue;
  low: ExitValue;
  last: ExitValue;
  reads: number;
}

/** Day by day (Eastern Time): selling at the day's highest, lowest and last bid for our side. Snapshots in any order. */
export function exitDays(c: ExitCall, snaps: ExitSnapshot[]): ExitDay[] {
  const days = new Map<string, ExitDay>();
  const sorted = [...snaps].sort((a, b) => a.readAt.getTime() - b.readAt.getTime());
  for (const s of sorted) {
    const v = exitValue(c, s);
    if (!v) continue;
    const d = etDay(s.readAt);
    const cur = days.get(d);
    if (!cur) days.set(d, { day: d, high: v, low: v, last: v, reads: 1 });
    else {
      if (v.bid > cur.high.bid) cur.high = v;
      if (v.bid < cur.low.bid) cur.low = v;
      cur.last = v;
      cur.reads += 1;
    }
  }
  return [...days.values()];
}

// ---------- take profit (a pre-set selling rule, compared with holding) ----------

export interface TakeProfit {
  /** The sale at the first logged price where our side's bid reached the threshold. */
  exit: ExitValue;
  /** Contracts the bids shown could not take, held to the result. */
  held: number;
  /** The whole call under the rule: the sale plus what was held; null while what was held has no result. */
  pnl: number | null;
}

/** True when the take-profit rule applies to a call: a fill bought below the threshold. */
export function takeProfitApplies(c: Pick<ExitCall, "fillContracts" | "entryPrice">): boolean {
  return c.fillContracts > 0 && c.entryPrice !== null && c.entryPrice < MEASURE_RULES.takeProfit.at - 1e-9;
}

/**
 * The call under the take-profit rule, given the first logged price at or
 * above the threshold (null when there was none) and what one contract of our
 * side paid at the result (null while there is none).
 */
export function takeProfitResult(c: ExitCall, trigger: ExitSnapshot | null, payPerContract: number | null): TakeProfit | null {
  if (!trigger || !takeProfitApplies(c)) return null;
  const exit = exitValue(c, trigger);
  if (!exit || exit.bid < MEASURE_RULES.takeProfit.at - 1e-9) return null;
  const held = c.fillContracts - exit.sold;
  if (held <= 0) return { exit, held: 0, pnl: exit.pnl };
  if (payPerContract === null) return { exit, held, pnl: null };
  const heldCost = ((c.fillCost + c.fillFee) * held) / c.fillContracts;
  return { exit, held, pnl: Math.round((exit.pnl + held * payPerContract - heldCost) * 100) / 100 };
}
