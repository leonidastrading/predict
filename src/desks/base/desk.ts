import { q } from "@/lib/db";
import { errorText } from "@/lib/health";
import { sha256 } from "@/lib/hash";
import { OutOfTime, type GetOptions } from "@/lib/http";
import { pct } from "@/lib/num";
import { marketProbYes } from "@/rules/scoring";
import type { Side } from "@/rules/fill";
import { BASE_DESKS, BASE_RULES } from "@/desks/base/rules";
import { bookKey, readLive, takeSide, writeSingleCall, type Target } from "@/desks/single";
import { saveCallSnapshot } from "@/lib/store";

// The baselines. Once a day a fixed rule draws a sample of watched markets,
// and three no-skill desks call each one on the same order-book snapshot:
//   always the market: buys the likelier side,
//   random pick:       buys a side chosen by a hash, on a market matched to one
//                      of our own calls (same category, similar time to close,
//                      priced 35-65¢); it does not use the daily sample,
//   long-shot fade:    buys against any side priced as a long shot.
// All three use the market's own price as their probability.

/** The day's sample: lowest hash of (day, market) first. Pure, so it can be redone by anyone. */
export function drawSample<T extends Target>(day: string, universe: T[], size: number = BASE_RULES.sampleSize): T[] {
  return [...universe]
    .map((t) => ({ t, h: sha256(`${day}|${t.venue}|${t.marketId}`) }))
    .sort((a, b) => (a.h < b.h ? -1 : a.h > b.h ? 1 : 0))
    .slice(0, size)
    .map((x) => x.t);
}

/** The random pick's side for a market matched to one of our calls: a fixed hash, not a view. */
export function randomSide(callId: number, t: Target): Side {
  return parseInt(sha256(`random|${callId}|${t.venue}|${t.marketId}`)[0]!, 16) % 2 === 0 ? "yes" : "no";
}

/** The side the long-shot fade buys, or null when neither side is priced as a long shot. */
export function fadeSide(midYes: number): Side | null {
  if (midYes <= BASE_RULES.longShotAt) return "no";
  if (midYes >= 1 - BASE_RULES.longShotAt) return "yes";
  return null;
}

/** Random pick only calls markets priced near even. */
export function inRandomBand(midYes: number): boolean {
  const [lo, hi] = BASE_RULES.randomBand;
  return midYes >= lo - 1e-9 && midYes <= hi + 1e-9;
}

/** True when a fill's average price is more than the allowed amount above the best price it took. */
export function tooMuchSlippage(fill: { avgPrice: number | null; parts: { price: number }[] }): boolean {
  const best = fill.parts[0]?.price;
  if (fill.avgPrice === null || best === undefined) return false;
  return fill.avgPrice - best > BASE_RULES.maxSlippage + 1e-9;
}

/**
 * Watched markets the baselines may sample: tradable in Michigan, closing soon
 * enough, never sampled before, and with a two-sided price logged recently.
 */
export async function baselineUniverse(): Promise<Target[]> {
  return q<Target>(
    `SELECT m.venue, m.market_id AS "marketId" FROM markets m
     JOIN LATERAL (
       SELECT s.yes_bid, s.yes_ask, s.read_at FROM price_snapshots s
       WHERE s.venue = m.venue AND s.market_id = m.market_id
       ORDER BY s.read_at DESC LIMIT 1
     ) last ON true
     WHERE m.watched AND m.tradable_in_mi AND NOT m.resolved
       AND (m.status IS NULL OR m.status IN ('active','open','MARKET_STATUS_OPEN'))
       AND m.close_time BETWEEN now() + make_interval(hours => $1::int) AND now() + make_interval(days => $2::int)
       AND last.read_at >= now() - make_interval(hours => $3::int)
       AND last.yes_bid > 0 AND last.yes_ask < 1 AND last.yes_ask >= last.yes_bid
       AND NOT EXISTS (SELECT 1 FROM calls c WHERE c.desk LIKE 'base.%' AND c.venue = m.venue AND c.market_id = m.market_id)
     ORDER BY m.venue, m.market_id`,
    [BASE_RULES.minHoursToClose, BASE_RULES.maxDaysToClose, BASE_RULES.twoSidedWithinHours],
  );
}

export interface BaselineOutcome {
  /** Sampled markets dealt with in this run (called, or skipped with a reason). */
  handled: number;
  calls: Record<string, number>;
  noCall: Record<string, number>;
  errors: string[];
}

const WHAT: Record<string, string> = {
  [BASE_DESKS.market]: "Always the market: it buys whichever side the market's own price makes likelier.",
  [BASE_DESKS.random]: "Random pick: matched to one of our own calls by category and time to close, on a market priced between 35¢ and 65¢, it buys a side chosen by a fixed hash, not by any view.",
  [BASE_DESKS.longshot]: "Long-shot fade: when one side is priced as a long shot, it buys the other side.",
};

export interface SampleInfo {
  day: string;
  /** How many markets the day's sample holds, and how many it was drawn from. */
  size: number;
  universe: number;
}

/**
 * Log the three baselines' calls for some of the day's sample. `items` carry
 * their place in the sample, so a run that stops early can be carried on.
 */
export async function callBaselines(
  info: SampleInfo,
  items: { target: Target; rank: number }[],
  opts: GetOptions,
  hasTime: () => boolean,
): Promise<BaselineOutcome> {
  const out: BaselineOutcome = { handled: 0, calls: {}, noCall: {}, errors: [] };
  const note = (why: string) => {
    out.noCall[why] = (out.noCall[why] ?? 0) + 1;
  };
  if (items.length === 0) return out;
  const live = await readLive(items.map((i) => i.target), opts, hasTime);
  out.errors.push(...live.errors);
  for (const { target: t, rank } of items) {
    if (!hasTime()) break;
    out.handled += 1;
    const snap = live.books.get(bookKey(t));
    const terms = live.fees.get(bookKey(t));
    if (!snap || !terms) {
      note("order book could not be read");
      continue;
    }
    const mid = marketProbYes(snap.yesBid, snap.yesAsk);
    if (mid === null) {
      note("no two-sided price");
      continue;
    }
    const p = Math.round(mid * 1e4) / 1e4;
    const picks: [string, Side | null][] = [
      [BASE_DESKS.market, p >= 0.5 ? "yes" : "no"],
      [BASE_DESKS.longshot, fadeSide(p)],
    ];
    const madeAt = new Date();
    let snapshotId: number | undefined;
    for (const [desk, side] of picks) {
      if (!side) continue; // the long-shot fade has nothing to fade here
      const c = takeSide(side, p, snap, terms, BASE_RULES.referenceStake);
      if (!c.ok) {
        note(c.why);
        continue;
      }
      if (tooMuchSlippage(c.choice.fill)) {
        note("fill more than 2¢ worse than the best price");
        continue;
      }
      try {
        snapshotId ??= await saveCallSnapshot(snap);
        await writeSingleCall(
          {
            desk,
            ourProbYes: p,
            reasons:
              `Baseline, not a view. ${WHAT[desk]} It takes the market's own price, about ${pct(p)} for YES, as its probability, ` +
              `so its forecast can only tie the market. Its paper result shows what trading with no view costs once the spread and fees are paid. ` +
              `This market was drawn by a fixed rule from the day's watched markets (number ${rank} of ${info.size}, from ${info.universe}).`,
            sources: [],
            extra: { baseline: true, sampleDay: info.day, sampleRank: rank, sampleSize: info.size, universe: info.universe, referenceStake: BASE_RULES.referenceStake },
          },
          snap,
          terms,
          c.choice,
          madeAt,
          snapshotId,
        );
        out.calls[desk] = (out.calls[desk] ?? 0) + 1;
      } catch (e) {
        if (e instanceof OutOfTime) throw e;
        out.errors.push(`${desk} ${t.marketId}: ${errorText(e)}`);
      }
    }
  }
  return out;
}

// ---------- the random pick, matched to our own calls ----------

/** One of our own calls still waiting for its matched random call. */
export interface MatchSource {
  id: number;
  desk: string;
  category: string;
  madeAt: Date;
  /** Hours from the call to its market's close, as the market stood at the call. */
  hoursToClose: number;
}

export interface MatchCandidate extends Target {
  hoursToClose: number;
  midYes: number;
}

/** Our own first calls with a fill, made in the last day, that have no matched random call yet. */
export async function matchSources(): Promise<MatchSource[]> {
  const rows = await q<{ id: string; desk: string; category: string; made_at: Date; hours: string | null }>(
    `SELECT c.id, c.desk, c.category, c.made_at, EXTRACT(EPOCH FROM (mv.close_time - c.made_at)) / 3600 AS hours
     FROM calls c JOIN market_versions mv ON mv.id = c.market_version_id
     WHERE c.repeat_of IS NULL AND c.fill_possible AND c.desk NOT LIKE 'base.%' AND c.desk <> 'gap'
       AND c.made_at >= now() - make_interval(hours => $1::int)
       AND NOT EXISTS (SELECT 1 FROM calls r WHERE r.desk = $2 AND r.extra->>'matchedTo' = c.id::text)
     ORDER BY c.made_at, c.id`,
    [BASE_RULES.randomMatch.withinHours, BASE_DESKS.random],
  );
  return rows
    .filter((r) => r.hours !== null && Number(r.hours) > 0)
    .map((r) => ({ id: Number(r.id), desk: r.desk, category: r.category, madeAt: new Date(r.made_at), hoursToClose: Number(r.hours) }));
}

/** Watched markets in one category with a recent two-sided price near even, closing within a window of hours from now. */
export async function matchCandidates(category: string, minHours: number, maxHours: number): Promise<MatchCandidate[]> {
  const [lo, hi] = BASE_RULES.randomBand;
  const rows = await q<{ venue: Target["venue"]; marketId: string; hours: string; mid: string }>(
    `SELECT m.venue, m.market_id AS "marketId", EXTRACT(EPOCH FROM (m.close_time - now())) / 3600 AS hours,
       (last.yes_bid + last.yes_ask) / 2 AS mid
     FROM markets m
     JOIN LATERAL (
       SELECT s.yes_bid, s.yes_ask, s.read_at FROM price_snapshots s
       WHERE s.venue = m.venue AND s.market_id = m.market_id
       ORDER BY s.read_at DESC LIMIT 1
     ) last ON true
     WHERE m.watched AND m.tradable_in_mi AND NOT m.resolved AND m.category = $1
       AND (m.status IS NULL OR m.status IN ('active','open','MARKET_STATUS_OPEN'))
       AND m.close_time BETWEEN now() + make_interval(secs => $2::float8 * 3600) AND now() + make_interval(secs => $3::float8 * 3600)
       AND last.read_at >= now() - make_interval(hours => $4::int)
       AND last.yes_bid > 0 AND last.yes_ask < 1 AND last.yes_ask >= last.yes_bid
       AND (last.yes_bid + last.yes_ask) / 2 BETWEEN $5::float8 AND $6::float8
       AND NOT EXISTS (SELECT 1 FROM calls c WHERE c.desk = $7 AND c.venue = m.venue AND c.market_id = m.market_id)
     ORDER BY m.venue, m.market_id`,
    [category, minHours, maxHours, BASE_RULES.twoSidedWithinHours, lo, hi, BASE_DESKS.random],
  );
  return rows.map((r) => ({ venue: r.venue, marketId: r.marketId, hoursToClose: Number(r.hours), midYes: Number(r.mid) }));
}

/** The time-to-close window for a match, in hours from now. */
export function matchWindow(src: Pick<MatchSource, "hoursToClose">): [number, number] {
  const { closeRatioLow, closeRatioHigh } = BASE_RULES.randomMatch;
  return [Math.max(BASE_RULES.minHoursToClose, src.hoursToClose * closeRatioLow), src.hoursToClose * closeRatioHigh];
}

/** Pure: the matched market, by the lowest hash of (call, market), skipping markets already taken. */
export function pickMatch(callId: number, candidates: Target[], taken: Set<string> = new Set()): Target | null {
  let best: { t: Target; h: string } | null = null;
  for (const t of candidates) {
    if (taken.has(`${t.venue}|${t.marketId}`)) continue;
    const h = sha256(`match|${callId}|${t.venue}|${t.marketId}`);
    if (!best || h < best.h) best = { t, h };
  }
  return best?.t ?? null;
}

const fmtDays = (h: number) => `${(h / 24).toFixed(1)} days`;

/** Make the matched random call for each of our recent calls that has none. */
export async function callMatchedRandom(opts: GetOptions, hasTime: () => boolean): Promise<BaselineOutcome> {
  const out: BaselineOutcome = { handled: 0, calls: {}, noCall: {}, errors: [] };
  const note = (why: string) => {
    out.noCall[why] = (out.noCall[why] ?? 0) + 1;
  };
  const sources = await matchSources();
  const taken = new Set<string>();
  for (const src of sources) {
    if (!hasTime()) break;
    out.handled += 1;
    const [minH, maxH] = matchWindow(src);
    const cands = await matchCandidates(src.category, minH, maxH);
    // Try the candidates in hash order until one has a usable book: never more than a few reads.
    let made = false;
    for (let tries = 0; tries < 3 && !made; tries++) {
      const t = pickMatch(src.id, cands, taken);
      if (!t) break;
      taken.add(`${t.venue}|${t.marketId}`);
      const live = await readLive([t], opts, hasTime);
      out.errors.push(...live.errors);
      const snap = live.books.get(bookKey(t));
      const terms = live.fees.get(bookKey(t));
      const mid = snap ? marketProbYes(snap.yesBid, snap.yesAsk) : null;
      if (!snap || !terms || mid === null || !inRandomBand(mid)) continue;
      const p = Math.round(mid * 1e4) / 1e4;
      const c = takeSide(randomSide(src.id, t), p, snap, terms, BASE_RULES.referenceStake);
      if (!c.ok || tooMuchSlippage(c.choice.fill)) continue;
      const cand = cands.find((x) => x.venue === t.venue && x.marketId === t.marketId)!;
      try {
        await writeSingleCall(
          {
            desk: BASE_DESKS.random,
            ourProbYes: p,
            reasons:
              `Baseline, not a view. ${WHAT[BASE_DESKS.random]} It takes the market's own price, about ${pct(p)} for YES, as its probability, ` +
              `so its forecast can only tie the market. Matched to call ${src.id} (${src.desk}): same category (${src.category}), ` +
              `about ${fmtDays(cand.hoursToClose)} to close against ${fmtDays(src.hoursToClose)} for that call.`,
            sources: [],
            extra: { baseline: true, matchedTo: String(src.id), matchedDesk: src.desk, category: src.category, hoursToCloseMatched: Math.round(src.hoursToClose * 10) / 10, hoursToClose: Math.round(cand.hoursToClose * 10) / 10, referenceStake: BASE_RULES.referenceStake },
          },
          snap,
          terms,
          c.choice,
        );
        out.calls[BASE_DESKS.random] = (out.calls[BASE_DESKS.random] ?? 0) + 1;
        made = true;
      } catch (e) {
        if (e instanceof OutOfTime) throw e;
        out.errors.push(`${BASE_DESKS.random} ${t.marketId}: ${errorText(e)}`);
      }
    }
    if (!made) note(cands.length === 0 ? "random pick: no market yet in the same category, with a similar time to close, priced 35-65¢" : "random pick: no usable order book among the matched markets yet");
  }
  return out;
}
