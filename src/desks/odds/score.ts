import { q } from "@/lib/db";
import { num } from "@/lib/num";
import { mulberry32, seedFrom } from "@/rules/measures";
import { brier, type Outcome01 } from "@/rules/scoring";
import { etDay } from "@/lib/time";
import { ODDS_RULES } from "@/desks/odds/rules";
import { ODDS_VERSION } from "@/desks/odds/prompt";
import type { WhatIf } from "@/desks/odds/desk";

// How the AI odds log is judged. Only the numbers stored at the forecast and
// the venue's published result are used.

export interface OddsRow {
  id: number;
  madeAt: Date;
  venue: "kalshi" | "polyus";
  marketId: string;
  title: string;
  subtitle: string | null;
  category: string;
  closeTime: Date;
  yesBid: number;
  yesAsk: number;
  marketProbYes: number;
  ourProbYes: number;
  confidence: string;
  sawMarketOdds: boolean;
  why: string;
  searches: number;
  whatIf: WhatIf | null;
  noBetBecause: string | null;
  aiModel: string;
  version: string;
  costUsd: number;
  outcome: string | null;
}

export async function loadOdds(): Promise<OddsRow[]> {
  const rows = await q<Record<string, unknown>>(
    `SELECT o.*, v.title, v.subtitle, r.outcome
     FROM ai_odds o JOIN market_versions v ON v.id = o.market_version_id
     LEFT JOIN LATERAL (SELECT outcome FROM resolutions r WHERE r.venue = o.venue AND r.market_id = o.market_id ORDER BY r.id DESC LIMIT 1) r ON true
     ORDER BY o.id DESC`,
  );
  return rows.map((r) => ({
    id: Number(r.id), madeAt: new Date(r.made_at as Date), venue: r.venue as OddsRow["venue"], marketId: r.market_id as string,
    title: r.title as string, subtitle: r.subtitle as string | null, category: r.category as string, closeTime: new Date(r.close_time as Date),
    yesBid: num(r.yes_bid)!, yesAsk: num(r.yes_ask)!, marketProbYes: num(r.market_prob_yes)!, ourProbYes: num(r.our_prob_yes)!,
    confidence: r.confidence as string, sawMarketOdds: r.saw_market_odds as boolean, why: r.why as string, searches: Number(r.searches),
    whatIf: r.what_if as WhatIf | null, noBetBecause: r.no_bet_because as string | null, aiModel: r.ai_model as string,
    version: r.version as string, costUsd: num(r.cost_usd)!, outcome: (r.outcome as string | null) ?? null,
  }));
}

export type OddsStatus = "scored" | "waiting to close" | "waiting for a result" | "not scored";

/** A forecast counts only once its close time, as known when it was made, has passed. */
export function oddsStatus(r: Pick<OddsRow, "closeTime" | "outcome">, now: Date): OddsStatus {
  if (r.closeTime.getTime() > now.getTime()) return "waiting to close";
  if (r.outcome === null || r.outcome === "disputed") return "waiting for a result";
  return r.outcome === "yes" || r.outcome === "no" ? "scored" : "not scored";
}

/** What the what-if bet made after fees, once the result is known. */
export function whatIfPnl(w: WhatIf, outcome: "yes" | "no"): number {
  return (w.side === outcome ? w.contracts : 0) - w.cost - w.fee;
}

export interface OddsLine {
  scored: number;
  brierAi: number | null;
  brierMarket: number | null;
  brierBlend: number | null;
  /** Market's Brier score less the AI's: above zero means the AI was closer. */
  gain: number | null;
  gainRange: [number, number] | null;
  bets: number;
  won: number;
  staked: number;
  fees: number;
  pnl: number;
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

/** 95% interval for a mean, redrawing whole groups. Seeded, so every page load agrees. */
export function groupedInterval(points: { v: number; group: string }[], seed: string): [number, number] | null {
  const groups = new Map<string, { sum: number; n: number }>();
  for (const p of points) {
    const g = groups.get(p.group) ?? { sum: 0, n: 0 };
    g.sum += p.v;
    g.n += 1;
    groups.set(p.group, g);
  }
  const gs = [...groups.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([, g]) => g);
  if (gs.length < 2) return null;
  const rand = mulberry32(seedFrom(seed));
  const means: number[] = [];
  for (let d = 0; d < ODDS_RULES.score.draws; d++) {
    let sum = 0;
    let n = 0;
    for (let i = 0; i < gs.length; i++) {
      const g = gs[Math.floor(rand() * gs.length)]!;
      sum += g.sum;
      n += g.n;
    }
    means.push(sum / n);
  }
  means.sort((a, b) => a - b);
  return [means[Math.floor(0.025 * means.length)]!, means[Math.ceil(0.975 * means.length) - 1]!];
}

export function scoreOdds(rows: OddsRow[], now: Date): OddsLine {
  const s = rows
    .filter((r) => oddsStatus(r, now) === "scored")
    .map((r) => {
      const y: Outcome01 = r.outcome === "yes" ? 1 : 0;
      const w = ODDS_RULES.score.blendShare;
      return { r, ai: brier(r.ourProbYes, y), mk: brier(r.marketProbYes, y), bl: brier(w * r.ourProbYes + (1 - w) * r.marketProbYes, y) };
    });
  const line: OddsLine = { scored: s.length, brierAi: null, brierMarket: null, brierBlend: null, gain: null, gainRange: null, bets: 0, won: 0, staked: 0, fees: 0, pnl: 0 };
  if (s.length === 0) return line;
  line.brierAi = mean(s.map((x) => x.ai));
  line.brierMarket = mean(s.map((x) => x.mk));
  line.brierBlend = mean(s.map((x) => x.bl));
  line.gain = line.brierMarket - line.brierAi;
  const byForecast = groupedInterval(s.map((x) => ({ v: x.mk - x.ai, group: String(x.r.id) })), "odds");
  const byDay = groupedInterval(s.map((x) => ({ v: x.mk - x.ai, group: etDay(x.r.closeTime) })), "odds-day");
  // Without at least two closing days the day-to-day swing cannot be judged, so no range is given.
  line.gainRange = byForecast && byDay ? (byDay[1] - byDay[0] > byForecast[1] - byForecast[0] ? byDay : byForecast) : null;
  for (const { r } of s) {
    if (!r.whatIf) continue;
    line.bets += 1;
    if (r.whatIf.side === r.outcome) line.won += 1;
    line.staked += r.whatIf.cost + r.whatIf.fee;
    line.fees += r.whatIf.fee;
    line.pnl += whatIfPnl(r.whatIf, r.outcome as "yes" | "no");
  }
  return line;
}

/** The verdict, by the test fixed in ODDS_RULES before the first forecast. */
export function oddsVerdict(l: OddsLine): string {
  const need = ODDS_RULES.score.minScored;
  if (l.scored < need || !l.gainRange) return `Too early to say: ${l.scored} of at least ${need} forecasts scored.`;
  if (l.gainRange[0] > 0)
    return l.pnl > 0
      ? "The AI's odds beat the market's price, and its what-if bets made money after fees."
      : "The AI's odds were closer than the market's price, but its what-if bets lost money after fees.";
  if (l.gainRange[1] < 0) return "The market's price beat the AI's odds.";
  return "No clear difference between the AI's odds and the market's price.";
}

export interface OddsSummary {
  version: string;
  /** Forecasts logged under an earlier version: listed, never mixed into the score. */
  otherVersions: number;
  total: number;
  waitingToClose: number;
  waitingForResult: number;
  notScored: number;
  sawMarketOdds: number;
  costUsd: number;
  all: OddsLine;
  byCategory: { category: string; logged: number; line: OddsLine }[];
  verdict: string;
}

export function summarizeOdds(rows: OddsRow[], now: Date = new Date(), version: string = ODDS_VERSION): OddsSummary {
  const cur = rows.filter((r) => r.version === version);
  const count = (s: OddsStatus) => cur.filter((r) => oddsStatus(r, now) === s).length;
  const all = scoreOdds(cur, now);
  const cats = [...new Set(cur.map((r) => r.category))].sort();
  return {
    version,
    otherVersions: rows.length - cur.length,
    total: cur.length,
    waitingToClose: count("waiting to close"),
    waitingForResult: count("waiting for a result"),
    notScored: count("not scored"),
    sawMarketOdds: cur.filter((r) => r.sawMarketOdds).length,
    costUsd: rows.reduce((a, r) => a + r.costUsd, 0),
    all,
    byCategory: cats.map((category) => {
      const mine = cur.filter((r) => r.category === category);
      return { category, logged: mine.length, line: scoreOdds(mine, now) };
    }),
    verdict: oddsVerdict(all),
  };
}
