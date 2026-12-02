import { q, tx } from "@/lib/db";
import { num } from "@/lib/num";
import type { FeeTerms, FillPart } from "@/rules/fees";
import { asksFor, type PaperFill, type Side } from "@/rules/fill";
import { SCORING_RULES, marketProbYes } from "@/rules/scoring";
import { rulesManifest, rulesVersion } from "@/rules/version";
import type { Level, Venue } from "@/venues/types";

// Calls are append-only. This module is the only place a call is written.
// It refuses anything that would let a call see the future: the price a call
// is judged against, and every source it cites, must have been read at or
// before the moment of the call.

export interface CallSource {
  title: string;
  url: string | null;
  /** ISO time this source was first seen by us. */
  firstSeenAt: string;
}

export interface NewCall {
  desk: string;
  venue: Venue;
  marketId: string;
  side: Side;
  /** Our probability that this market resolves YES. */
  ourProbYes: number;
  /** The logged order-book snapshot the call is made on. */
  snapshotId: number;
  feeTerms: FeeTerms;
  /** The dearest price the desk would pay for its side, if it has one. */
  limitPrice: number | null;
  /** The paper fill at the desk's reference stake (contracts 0 = no fill possible). */
  fill: PaperFill;
  edgeAfterFees: number | null;
  reasons: string;
  sources: CallSource[];
  aiModel: string | null;
  promptVersion: string | null;
  exitRule?: string;
  extra?: Record<string, unknown>;
}

export interface RecordedIdea {
  ids: number[];
  /** True when every leg repeats an earlier call inside the repeat window. */
  repeat: boolean;
}

interface SnapshotRow {
  id: string;
  venue: string;
  market_id: string;
  read_at: Date;
  source: string;
  yes_bid: string | null;
  yes_ask: string | null;
  last_price: string | null;
  yes_bids: Level[] | null;
  yes_asks: Level[] | null;
}

/** The fill must come from the snapshot: every price used is shown there, for no more than is shown. */
export function fillWithinDepth(side: Side, fill: PaperFill, yesBids: Level[], yesAsks: Level[]): string | null {
  if (fill.contracts <= 0) return null;
  const asks = asksFor(side, { yesBids, yesAsks });
  for (const part of fill.parts) {
    const level = asks.find(([p]) => Math.abs(p - part.price) < 1e-9);
    if (!level) return `fill uses a price (${part.price}) that is not in the snapshot`;
    if (part.qty > level[1] + 1e-9) return `fill takes ${part.qty} at ${part.price} but only ${level[1]} were shown`;
  }
  const total = fill.parts.reduce((s, p) => s + p.qty, 0);
  if (Math.abs(total - fill.contracts) > 1e-9) return "fill parts do not add up to the contracts filled";
  return null;
}

/**
 * Record one idea: one call, or several linked calls (the legs of a
 * cross-venue gap). All legs are written together or not at all.
 */
export async function recordIdea(
  legs: NewCall[],
  opts: { madeAt?: Date; groupId?: string | null } = {},
): Promise<RecordedIdea> {
  if (legs.length === 0) throw new Error("an idea needs at least one call");
  const madeAt = opts.madeAt ?? new Date();
  const version = rulesVersion();
  const windowMs = SCORING_RULES.repeatWindowHours * 3600_000;

  return tx(async (c) => {
    await c.query(
      "INSERT INTO rule_versions (version, manifest) VALUES ($1, $2) ON CONFLICT (version) DO NOTHING",
      [version, JSON.stringify(rulesManifest())],
    );
    const ids: number[] = [];
    let repeats = 0;
    for (const leg of legs) {
      if (!(leg.ourProbYes >= 0 && leg.ourProbYes <= 1)) throw new Error("our probability must be between 0 and 1");
      // One writer at a time per desk + market + side, so repeats are counted correctly.
      await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        `call|${leg.desk}|${leg.venue}|${leg.marketId}|${leg.side}`,
      ]);

      const snapRes = await c.query<SnapshotRow>(
        `SELECT id, venue, market_id, read_at, source, yes_bid, yes_ask, last_price, yes_bids, yes_asks
         FROM price_snapshots WHERE id = $1`,
        [leg.snapshotId],
      );
      const snap = snapRes.rows[0];
      if (!snap) throw new Error(`snapshot ${leg.snapshotId} does not exist`);
      if (snap.venue !== leg.venue || snap.market_id !== leg.marketId) {
        throw new Error("the snapshot belongs to a different market");
      }
      if (snap.source !== "book") throw new Error("a call needs an order-book snapshot (with depth)");
      if (new Date(snap.read_at).getTime() > madeAt.getTime()) {
        throw new Error("no hindsight: the snapshot was read after the moment of the call");
      }
      for (const s of leg.sources) {
        const t = new Date(s.firstSeenAt).getTime();
        if (!Number.isFinite(t) || t > madeAt.getTime()) {
          throw new Error(`no hindsight: source "${s.title}" was first seen after the moment of the call`);
        }
      }
      const yesBids = snap.yes_bids ?? [];
      const yesAsks = snap.yes_asks ?? [];
      const depthProblem = fillWithinDepth(leg.side, leg.fill, yesBids, yesAsks);
      if (depthProblem) throw new Error(`paper fill rejected: ${depthProblem}`);

      const mk = await c.query<{ latest_version_id: string; category: string; tradable_in_mi: boolean }>(
        "SELECT latest_version_id, category, tradable_in_mi FROM markets WHERE venue = $1 AND market_id = $2",
        [leg.venue, leg.marketId],
      );
      const market = mk.rows[0];
      if (!market) throw new Error(`market ${leg.venue}/${leg.marketId} is not in the catalogue`);

      const original = await c.query<{ id: string }>(
        `SELECT id FROM calls
         WHERE desk = $1 AND venue = $2 AND market_id = $3 AND side = $4 AND repeat_of IS NULL
           AND made_at > $5 AND made_at <= $6
         ORDER BY made_at DESC LIMIT 1`,
        [leg.desk, leg.venue, leg.marketId, leg.side, new Date(madeAt.getTime() - windowMs), madeAt],
      );
      const repeatOf = original.rows[0]?.id ?? null;
      if (repeatOf) repeats += 1;

      const bid = num(snap.yes_bid);
      const ask = num(snap.yes_ask);
      const mid = marketProbYes(bid, ask);
      const filled = leg.fill.contracts > 0;
      const ins = await c.query<{ id: string }>(
        `INSERT INTO calls (made_at, desk, venue, market_id, market_version_id, category, tradable_in_mi, side,
           our_prob_yes, snapshot_id, snapshot_read_at, yes_bid, yes_ask, yes_mid, last_price, yes_bids, yes_asks,
           fee_terms, limit_price, fill_possible, fill_limited_by, fill_contracts, fill_avg_price, fill_cost,
           fill_fee, fill_parts, edge_after_fees, reasons, sources, ai_model, prompt_version, rules_version,
           exit_rule, repeat_of, group_id, extra)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,
           $27,$28,$29,$30,$31,$32,$33,$34,$35,$36)
         RETURNING id`,
        [
          madeAt,
          leg.desk,
          leg.venue,
          leg.marketId,
          market.latest_version_id,
          market.category,
          market.tradable_in_mi,
          leg.side,
          leg.ourProbYes,
          leg.snapshotId,
          snap.read_at,
          bid,
          ask,
          mid === null ? null : Math.round(mid * 1e4) / 1e4,
          num(snap.last_price),
          JSON.stringify(yesBids),
          JSON.stringify(yesAsks),
          JSON.stringify(leg.feeTerms),
          leg.limitPrice,
          filled,
          leg.fill.limitedBy,
          leg.fill.contracts,
          leg.fill.avgPrice,
          leg.fill.cost,
          leg.fill.fee,
          JSON.stringify(leg.fill.parts),
          leg.edgeAfterFees,
          leg.reasons,
          JSON.stringify(leg.sources),
          leg.aiModel,
          leg.promptVersion,
          version,
          leg.exitRule ?? "hold to resolution",
          repeatOf,
          opts.groupId ?? null,
          JSON.stringify(leg.extra ?? {}),
        ],
      );
      ids.push(Number(ins.rows[0]!.id));
    }
    return { ids, repeat: repeats === legs.length };
  });
}

export async function addCallNote(
  callId: number,
  kind: "correction" | "note",
  body: string,
  author: string,
): Promise<void> {
  const text = body.trim();
  if (!text) throw new Error("a note needs some text");
  await q("INSERT INTO call_notes (call_id, kind, body, author) VALUES ($1,$2,$3,$4)", [callId, kind, text, author]);
}

// ---- reading ----

export interface CallRow {
  id: number;
  madeAt: Date;
  desk: string;
  venue: Venue;
  marketId: string;
  title: string;
  category: string;
  tradableInMi: boolean;
  side: Side;
  ourProbYes: number;
  snapshotId: number;
  snapshotReadAt: Date;
  yesBid: number | null;
  yesAsk: number | null;
  yesMid: number | null;
  lastPrice: number | null;
  yesBids: Level[];
  yesAsks: Level[];
  feeTerms: FeeTerms;
  limitPrice: number | null;
  fillPossible: boolean;
  fillLimitedBy: string;
  fillContracts: number;
  fillAvgPrice: number | null;
  fillCost: number;
  fillFee: number;
  fillParts: FillPart[];
  edgeAfterFees: number | null;
  reasons: string;
  sources: CallSource[];
  aiModel: string | null;
  promptVersion: string | null;
  rulesVersion: string;
  exitRule: string;
  repeatOf: number | null;
  groupId: string | null;
  extra: Record<string, unknown>;
  closeTime: Date | null;
  /** The market's close time as the venue lists it now (venues sometimes move it after a call). For display only. */
  currentCloseTime: Date | null;
  /** The venue's event the market belongs to, as logged at the call. */
  eventId: string | null;
}

interface CallDbRow {
  [k: string]: unknown;
}

export function toCallRow(r: CallDbRow): CallRow {
  return {
    id: Number(r.id),
    madeAt: new Date(r.made_at as string),
    desk: r.desk as string,
    venue: r.venue as Venue,
    marketId: r.market_id as string,
    title: (r.title as string) ?? (r.market_id as string),
    category: r.category as string,
    tradableInMi: r.tradable_in_mi as boolean,
    side: r.side as Side,
    ourProbYes: Number(r.our_prob_yes),
    snapshotId: Number(r.snapshot_id),
    snapshotReadAt: new Date(r.snapshot_read_at as string),
    yesBid: num(r.yes_bid),
    yesAsk: num(r.yes_ask),
    yesMid: num(r.yes_mid),
    lastPrice: num(r.last_price),
    yesBids: (r.yes_bids as Level[]) ?? [],
    yesAsks: (r.yes_asks as Level[]) ?? [],
    feeTerms: r.fee_terms as FeeTerms,
    limitPrice: num(r.limit_price),
    fillPossible: r.fill_possible as boolean,
    fillLimitedBy: (r.fill_limited_by as string) ?? "",
    fillContracts: Number(r.fill_contracts),
    fillAvgPrice: num(r.fill_avg_price),
    fillCost: Number(r.fill_cost),
    fillFee: Number(r.fill_fee),
    fillParts: (r.fill_parts as FillPart[]) ?? [],
    edgeAfterFees: num(r.edge_after_fees),
    reasons: r.reasons as string,
    sources: (r.sources as CallSource[]) ?? [],
    aiModel: (r.ai_model as string) ?? null,
    promptVersion: (r.prompt_version as string) ?? null,
    rulesVersion: r.rules_version as string,
    exitRule: r.exit_rule as string,
    repeatOf: r.repeat_of === null || r.repeat_of === undefined ? null : Number(r.repeat_of),
    groupId: (r.group_id as string) ?? null,
    extra: (r.extra as Record<string, unknown>) ?? {},
    closeTime: r.close_time ? new Date(r.close_time as string) : null,
    currentCloseTime: r.current_close_time ? new Date(r.current_close_time as string) : r.close_time ? new Date(r.close_time as string) : null,
    eventId: (r.event_id as string) ?? null,
  };
}

const CALL_SELECT = `
  SELECT c.*, v.title, v.close_time, v.event_id, lv.close_time AS current_close_time
  FROM calls c JOIN market_versions v ON v.id = c.market_version_id
  LEFT JOIN markets m ON m.venue = c.venue AND m.market_id = c.market_id
  LEFT JOIN market_versions lv ON lv.id = m.latest_version_id`;

export async function loadCalls(): Promise<CallRow[]> {
  const rows = await q<CallDbRow>(`${CALL_SELECT} ORDER BY c.made_at ASC, c.id ASC`);
  return rows.map(toCallRow);
}

export async function loadCall(id: number): Promise<CallRow | null> {
  const rows = await q<CallDbRow>(`${CALL_SELECT} WHERE c.id = $1`, [id]);
  return rows[0] ? toCallRow(rows[0]) : null;
}

export interface CallNote {
  id: number;
  callId: number;
  at: Date;
  kind: "correction" | "note";
  body: string;
  author: string;
}

export async function loadNotes(callId?: number): Promise<CallNote[]> {
  const rows = await q<{ id: string; call_id: string; at: Date; kind: "correction" | "note"; body: string; author: string }>(
    `SELECT id, call_id, at, kind, body, author FROM call_notes ${callId ? "WHERE call_id = $1" : ""} ORDER BY at ASC, id ASC`,
    callId ? [callId] : [],
  );
  return rows.map((r) => ({ id: Number(r.id), callId: Number(r.call_id), at: r.at, kind: r.kind, body: r.body, author: r.author }));
}
