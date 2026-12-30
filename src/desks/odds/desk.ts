import { q } from "@/lib/db";
import { AI_HALTS, aiStructured, type AiFailure } from "@/lib/ai";
import { errorText } from "@/lib/health";
import { sha256 } from "@/lib/hash";
import { OutOfTime, type GetOptions } from "@/lib/http";
import { clipText, logLine } from "@/lib/log";
import { saveCallSnapshot } from "@/lib/store";
import { etDay } from "@/lib/time";
import { marketProbYes } from "@/rules/scoring";
import type { FeeTerms } from "@/rules/fees";
import { bookKey, chooseSide, readLive, type Target } from "@/desks/single";
import { ODDS_PURPOSE, ODDS_RULES } from "@/desks/odds/rules";
import { ODDS_SYSTEM, ODDS_VERSION, OddsSchema, oddsText } from "@/desks/odds/prompt";
import type { Snapshot } from "@/venues/types";

// The AI odds log. Each day a fixed rule draws open markets, one per event
// with the categories taking turns. For each, the live order book is read and
// stored, the AI is asked for its own odds without seeing the price, and both
// are written to ai_odds (append-only). It never writes a call.

export interface OddsCandidate extends Target {
  eventKey: string;
  category: string;
}

/** Open markets that may be drawn: tradable in Michigan, closing soon, traded, priced inside the range, event never asked before. */
export async function oddsUniverse(): Promise<OddsCandidate[]> {
  const [lo, hi] = ODDS_RULES.midRange;
  return q<OddsCandidate>(
    `SELECT m.venue, m.market_id AS "marketId", COALESCE(v.event_id, m.market_id) AS "eventKey", m.category
     FROM markets m JOIN market_versions v ON v.id = m.latest_version_id
     JOIN LATERAL (
       SELECT s.yes_bid, s.yes_ask, s.read_at FROM price_snapshots s
       WHERE s.venue = m.venue AND s.market_id = m.market_id
       ORDER BY s.read_at DESC LIMIT 1
     ) last ON true
     WHERE m.tradable_in_mi AND NOT m.is_sports AND NOT m.resolved
       AND (m.status IS NULL OR m.status IN ('active','open','MARKET_STATUS_OPEN'))
       AND m.close_time BETWEEN now() + make_interval(hours => $1::int) AND now() + make_interval(days => $2::int)
       AND (m.watched OR m.last_volume_24h >= $3::numeric)
       AND last.read_at >= now() - make_interval(hours => $4::int)
       AND last.yes_bid > 0 AND last.yes_ask < 1 AND last.yes_ask >= last.yes_bid
       AND last.yes_ask - last.yes_bid <= $5::numeric
       AND (last.yes_bid + last.yes_ask) / 2 BETWEEN $6::numeric AND $7::numeric
       AND NOT EXISTS (SELECT 1 FROM ai_odds o WHERE o.venue = m.venue AND o.event_key = COALESCE(v.event_id, m.market_id))
     ORDER BY m.venue, m.market_id`,
    [ODDS_RULES.minHoursToClose, ODDS_RULES.maxDaysToClose, ODDS_RULES.minVolume24h, ODDS_RULES.priceWithinHours, ODDS_RULES.maxSpread, lo, hi],
  );
}

/** Pure: the day's draw. One market per event, categories taking turns, everything ordered by hash. */
export function drawOdds(day: string, universe: OddsCandidate[], size: number = ODDS_RULES.drawSize): OddsCandidate[] {
  const byHash = (a: { h: string }, b: { h: string }) => (a.h < b.h ? -1 : a.h > b.h ? 1 : 0);
  const events = new Set<string>();
  const byCategory = new Map<string, OddsCandidate[]>();
  for (const { c } of universe.map((c) => ({ c, h: sha256(`odds|${day}|${c.venue}|${c.marketId}`) })).sort(byHash)) {
    const e = `${c.venue}|${c.eventKey}`;
    if (events.has(e)) continue;
    events.add(e);
    byCategory.set(c.category, [...(byCategory.get(c.category) ?? []), c]);
  }
  const turns = [...byCategory.keys()].map((k) => ({ k, h: sha256(`odds|${day}|${k}`) })).sort(byHash);
  const out: OddsCandidate[] = [];
  for (let i = 0; out.length < size; i++) {
    const round = turns.map(({ k }) => byCategory.get(k)![i]).filter((c): c is OddsCandidate => !!c);
    if (round.length === 0) break;
    out.push(...round.slice(0, size - out.length));
  }
  return out;
}

/** Forecasts already logged on a day (ET). */
export async function oddsLoggedOn(day: string): Promise<number> {
  const [r] = await q<{ n: string }>("SELECT count(*)::text AS n FROM ai_odds WHERE et_day = $1", [day]);
  return Number(r?.n ?? 0);
}

export interface WhatIf {
  side: "yes" | "no";
  contracts: number;
  avgPrice: number;
  cost: number;
  fee: number;
  edge: number;
}

/** Pure: the bet our odds would have made at this book, or why none. */
export function whatIfBet(p: number, snap: Snapshot, terms: FeeTerms): { bet: WhatIf | null; why: string | null } {
  const c = chooseSide(p, snap, terms, ODDS_RULES.whatIf);
  if (!c.ok) return { bet: null, why: c.why };
  const f = c.choice.fill;
  return { bet: { side: c.choice.side, contracts: f.contracts, avgPrice: f.avgPrice!, cost: f.cost, fee: f.fee, edge: c.choice.edge! }, why: null };
}

export interface WaveOutcome {
  logged: number;
  costUsd: number;
  searches: number;
  /** Markets dealt with (logged, or skipped for good today). A market that met the cap is not here: it is still waiting. */
  handled: string[];
  skipped: Record<string, number>;
  errors: string[];
  /** Set when no more should be asked in this run. */
  stopped: { kind: AiFailure; message: string } | null;
}

/** Ask about up to one wave of markets, side by side, and log each answer. */
export async function askWave(targets: OddsCandidate[], opts: GetOptions, hasTime: () => boolean): Promise<WaveOutcome> {
  const out: WaveOutcome = { logged: 0, costUsd: 0, searches: 0, handled: [], skipped: {}, errors: [], stopped: null };
  const skip = (t: Target, why: string) => {
    out.handled.push(bookKey(t));
    out.skipped[why] = (out.skipped[why] ?? 0) + 1;
  };
  const live = await readLive(targets, opts, hasTime);
  out.errors.push(...live.errors);
  const [lo, hi] = ODDS_RULES.midRange;

  await Promise.all(
    targets.map(async (t) => {
      const snap = live.books.get(bookKey(t));
      const terms = live.fees.get(bookKey(t));
      if (!snap || !terms) return skip(t, "order book could not be read");
      const mid = marketProbYes(snap.yesBid, snap.yesAsk);
      if (mid === null) return skip(t, "no two-sided price now");
      if (mid < lo - 1e-9 || mid > hi + 1e-9) return skip(t, "the price has left the range");
      if (snap.yesAsk! - snap.yesBid! > ODDS_RULES.maxSpread + 1e-9) return skip(t, "the spread is too wide now");
      try {
        const [m] = await q<{ id: string; title: string; subtitle: string | null; rules_primary: string | null; rules_secondary: string | null; close_time: Date }>(
          `SELECT v.id, v.title, v.subtitle, v.rules_primary, v.rules_secondary, v.close_time
           FROM markets m JOIN market_versions v ON v.id = m.latest_version_id WHERE m.venue = $1 AND m.market_id = $2`,
          [t.venue, t.marketId],
        );
        if (!m?.close_time) return skip(t, "no close time");
        const closeTime = new Date(m.close_time);
        const r = await aiStructured({
          purpose: ODDS_PURPOSE,
          budget: "odds",
          model: ODDS_RULES.ai.model,
          system: ODDS_SYSTEM,
          user: oddsText({ title: m.title, subtitle: m.subtitle, rulesPrimary: m.rules_primary, rulesSecondary: m.rules_secondary, closeTime }, snap.readAt),
          schema: OddsSchema,
          maxTokens: ODDS_RULES.ai.maxTokens,
          effort: ODDS_RULES.ai.effort,
          timeoutMs: ODDS_RULES.ai.timeoutMs,
          reserveUsd: ODDS_RULES.ai.reserveUsd,
          webSearch: { maxUses: ODDS_RULES.ai.maxSearches, blockedDomains: [...ODDS_RULES.ai.blockedDomains] },
        });
        out.costUsd += r.costUsd;
        if (!r.ok) {
          if (AI_HALTS.includes(r.kind)) {
            // Something broken outranks the cap: one of a wave meeting the cap must not hide it.
            if (!out.stopped || out.stopped.kind === "cap reached") out.stopped = { kind: r.kind, message: r.message };
          } else skip(t, `AI: ${r.kind}`);
          if (r.kind !== "cap reached") out.errors.push(`${t.marketId}: ${r.message}`);
          return;
        }
        const pctYes = r.value.chance_yes_percent;
        if (!Number.isFinite(pctYes) || pctYes < 0 || pctYes > 100) return skip(t, "AI: the chance was not between 0 and 100");
        const p = Math.min(0.99, Math.max(0.01, pctYes / 100));
        const { bet, why } = whatIfBet(p, snap, terms);
        const snapshotId = await saveCallSnapshot(snap);
        const madeAt = new Date();
        const [row] = await q<{ id: string }>(
          `INSERT INTO ai_odds (made_at, et_day, venue, market_id, market_version_id, event_key, category, close_time, snapshot_id,
             price_read_at, yes_bid, yes_ask, market_prob_yes, our_prob_yes, confidence, saw_market_odds, why, searches, what_if,
             no_bet_because, ai_model, version, cost_usd)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23)
           ON CONFLICT (venue, event_key) DO NOTHING RETURNING id`,
          [
            madeAt, etDay(madeAt), t.venue, t.marketId, m.id, t.eventKey, t.category, closeTime, snapshotId, snap.readAt, snap.yesBid,
            snap.yesAsk, mid, p, r.value.confidence, r.value.saw_market_odds, r.value.why, r.searches, bet ? JSON.stringify(bet) : null,
            why, r.model, ODDS_VERSION, r.costUsd,
          ],
        );
        if (!row) return skip(t, "this event already has a forecast");
        out.handled.push(bookKey(t));
        out.logged += 1;
        out.searches += r.searches;
        // One line per forecast in the platform logs, so the log can be reviewed without signing in.
        logLine({
          aiOdds: {
            id: Number(row.id), venue: t.venue, market: t.marketId, category: t.category, title: clipText(m.title, 90), ours: p, bid: snap.yesBid,
            ask: snap.yesAsk, confidence: r.value.confidence, sawOdds: r.value.saw_market_odds, searches: r.searches, whatIf: bet?.side ?? null,
            costUsd: Math.round(r.costUsd * 1e4) / 1e4, why: clipText(r.value.why, 220),
          },
        });
      } catch (e) {
        if (e instanceof OutOfTime) throw e;
        out.errors.push(`${t.marketId}: ${errorText(e)}`);
        skip(t, "error");
      }
    }),
  );
  return out;
}
