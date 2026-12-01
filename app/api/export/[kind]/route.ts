import { type NextRequest } from "next/server";
import { q } from "@/lib/db";
import { csvResponse, toCsv } from "@/lib/csv";
import { buildLedger } from "@/lib/ledger";
import { loadNotes } from "@/lib/calls";
import { etDay, fmtET } from "@/lib/time";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

// CSV exports. Basic auth is enforced by proxy.ts for every path here.
// Calls, the ledger and the paper book all come from the one ledger, so an
// export can never disagree with a page.

// Fixed column lists, so an empty export still carries its full header.
const CALL_COLS = [
  "call_id", "made_at", "made_at_et", "desk", "venue", "market_id", "title", "category", "tradable_in_mi", "side",
  "our_prob_yes", "market_yes_bid", "market_yes_ask", "market_yes_mid", "market_last", "snapshot_id", "snapshot_read_at",
  "edge_after_fees", "fill_possible", "fill_limited_by", "fill_contracts", "fill_avg_price", "fill_cost", "fill_fee",
  "fill_parts", "depth_yes_bids", "depth_yes_asks", "fee_terms", "limit_price", "reasons", "sources", "ai_model",
  "prompt_version", "rules_version", "exit_rule", "repeat_of", "idea", "trial", "notes",
];
const LEDGER_COLS = [
  "call_id", "made_at", "made_at_et", "desk", "venue", "market_id", "title", "side", "our_prob_yes", "market_prob_yes",
  "repeat_of", "repeats", "outcome", "settlement_value_yes", "resolved_at", "result_first_seen_at", "scored",
  "not_scored_because", "brier_ours", "brier_market", "log_loss_ours", "log_loss_market", "beat_market",
  "reference_fill_pnl", "edge_after_fees", "trial", "rules_version",
];

export async function GET(req: NextRequest, ctx: { params: Promise<{ kind: string }> }) {
  const { kind } = await ctx.params;
  const sp = req.nextUrl.searchParams;
  const day = etDay();

  if (kind === "markets") {
    const rows = await q(
      `SELECT m.venue, m.market_id, v.title, v.category, v.venue_category, v.tradable_in_mi, v.is_sports,
         v.status, v.open_time, v.close_time, v.expected_resolve_time, v.rules_primary, v.rules_secondary,
         v.settlement_sources, v.contract_terms_url, v.fee_schedule, v.mi_policy, m.watched, m.resolved,
         v.first_seen_at AS version_first_seen_at
       FROM markets m JOIN market_versions v ON v.id = m.latest_version_id
       ORDER BY m.venue, m.market_id LIMIT 100000`,
    );
    const out = rows.map((r) => ({ ...r, close_time_et: fmtET(r.close_time as Date) }));
    return csvResponse(
      `markets-${day}.csv`,
      toCsv(
        [
          "venue", "market_id", "title", "category", "venue_category", "tradable_in_mi", "is_sports", "status",
          "open_time", "close_time", "close_time_et", "expected_resolve_time", "rules_primary", "rules_secondary",
          "settlement_sources", "contract_terms_url", "fee_schedule", "mi_policy", "watched", "resolved",
          "version_first_seen_at",
        ],
        out,
      ),
    );
  }

  if (kind === "snapshots") {
    const venue = sp.get("venue");
    const market = sp.get("market");
    if (!venue || !market) return new Response("venue and market are required", { status: 400 });
    const rows = await q(
      `SELECT venue, market_id, read_at, source, yes_bid, yes_ask, no_bid, no_ask, last_price, yes_bid_size,
         yes_ask_size, yes_bids, yes_asks, volume, volume_24h, open_interest, status
       FROM price_snapshots WHERE venue = $1 AND market_id = $2 ORDER BY read_at`,
      [venue, market],
    );
    const out = rows.map((r) => ({ ...r, read_at_et: fmtET(r.read_at as Date) }));
    return csvResponse(
      `snapshots-${venue}-${market.replace(/[^A-Za-z0-9._-]/g, "_")}.csv`,
      toCsv(
        [
          "venue", "market_id", "read_at", "read_at_et", "source", "yes_bid", "yes_ask", "no_bid", "no_ask",
          "last_price", "yes_bid_size", "yes_ask_size", "yes_bids", "yes_asks", "volume", "volume_24h",
          "open_interest", "status",
        ],
        out,
      ),
    );
  }

  if (kind === "resolutions") {
    const rows = await q(
      "SELECT venue, market_id, outcome, settlement_value, resolved_at, source, venue_status, seen_at FROM resolutions ORDER BY seen_at",
    );
    return csvResponse(
      `resolutions-${day}.csv`,
      toCsv(["venue", "market_id", "outcome", "settlement_value", "resolved_at", "source", "venue_status", "seen_at"], rows),
    );
  }

  if (kind === "calls" || kind === "ledger" || kind === "book") {
    const l = await buildLedger();

    if (kind === "calls") {
      // The call exactly as logged, plus any notes (kept apart from the call).
      const notes = await loadNotes();
      const notesBy = new Map<number, string[]>();
      for (const n of notes) {
        const list = notesBy.get(n.callId) ?? [];
        list.push(`${n.kind} ${n.at.toISOString()} ${n.author}: ${n.body}`);
        notesBy.set(n.callId, list);
      }
      const rows = l.calls.map((c) => ({
        call_id: c.id, made_at: c.madeAt, made_at_et: fmtET(c.madeAt), desk: c.desk, venue: c.venue, market_id: c.marketId,
        title: c.title, category: c.category, tradable_in_mi: c.tradableInMi, side: c.side, our_prob_yes: c.ourProbYes,
        market_yes_bid: c.yesBid, market_yes_ask: c.yesAsk, market_yes_mid: c.yesMid, market_last: c.lastPrice,
        snapshot_id: c.snapshotId, snapshot_read_at: c.snapshotReadAt, edge_after_fees: c.edgeAfterFees,
        fill_possible: c.fillPossible, fill_limited_by: c.fillLimitedBy, fill_contracts: c.fillContracts,
        fill_avg_price: c.fillAvgPrice, fill_cost: c.fillCost, fill_fee: c.fillFee, fill_parts: c.fillParts,
        depth_yes_bids: c.yesBids, depth_yes_asks: c.yesAsks, fee_terms: c.feeTerms, limit_price: c.limitPrice,
        reasons: c.reasons, sources: c.sources, ai_model: c.aiModel, prompt_version: c.promptVersion,
        rules_version: c.rulesVersion, exit_rule: c.exitRule, repeat_of: c.repeatOf, idea: c.groupId, trial: c.trial,
        notes: (notesBy.get(c.id) ?? []).join(" || "),
      }));
      return csvResponse(`calls-${day}.csv`, toCsv(CALL_COLS, rows));
    }

    if (kind === "ledger") {
      // One row per call with its result and score: ours against the market's.
      const rows = l.calls.map((c) => ({
        call_id: c.id, made_at: c.madeAt, made_at_et: fmtET(c.madeAt), desk: c.desk, venue: c.venue, market_id: c.marketId,
        title: c.title, side: c.side, our_prob_yes: c.ourProbYes, market_prob_yes: c.yesMid, repeat_of: c.repeatOf,
        repeats: c.repeats, outcome: c.resolution?.outcome ?? "", settlement_value_yes: c.resolution?.settlementValue ?? "",
        resolved_at: c.resolution?.resolvedAt ?? "", result_first_seen_at: c.resolution?.seenAt ?? "",
        scored: c.score.scored, not_scored_because: c.score.reason, brier_ours: c.score.brierOurs,
        brier_market: c.score.brierMarket, log_loss_ours: c.score.logLossOurs, log_loss_market: c.score.logLossMarket,
        beat_market: c.score.beatMarket ?? "", reference_fill_pnl: c.referencePnl ?? "", edge_after_fees: c.edgeAfterFees,
        trial: c.trial, rules_version: c.rulesVersion,
      }));
      return csvResponse(`ledger-${day}.csv`, toCsv(LEDGER_COLS, rows));
    }

    // The paper book under the current settings: one row per leg of each position, then ideas not taken.
    const rows: Record<string, unknown>[] = [];
    for (const p of l.positions) {
      for (const leg of p.legs) {
        rows.push({
          position: p.key, desk: p.desk, opened_at: p.openedAt, opened_at_et: fmtET(p.openedAt), status: p.status,
          call_id: leg.callId, venue: leg.venue, market_id: leg.marketId, title: leg.title, side: leg.side,
          contracts: leg.contracts, avg_price: leg.avgPrice, cost: leg.cost, fee: leg.fee, outcome: leg.outcome ?? "",
          leg_payout: leg.payout ?? "", position_cost: p.cost, position_fees: p.fees, position_payout: p.payout ?? "",
          position_pnl: p.pnl ?? "", closed_at: p.closedAt ?? "", not_taken_because: "",
          book_position_dollars: l.book.positionDollars, book_max_new_per_day: l.book.maxNewPerDay,
        });
      }
    }
    for (const s of l.skipped) {
      rows.push({
        position: s.key, desk: s.desk, opened_at: s.at, opened_at_et: fmtET(s.at), status: "not taken",
        call_id: s.callIds.join(" "), not_taken_because: s.reason,
        book_position_dollars: l.book.positionDollars, book_max_new_per_day: l.book.maxNewPerDay,
      });
    }
    const cols = [
      "position", "desk", "opened_at", "opened_at_et", "status", "call_id", "venue", "market_id", "title", "side",
      "contracts", "avg_price", "cost", "fee", "outcome", "leg_payout", "position_cost", "position_fees",
      "position_payout", "position_pnl", "closed_at", "not_taken_because", "book_position_dollars", "book_max_new_per_day",
    ];
    return csvResponse(`book-${day}.csv`, toCsv(cols, rows));
  }

  if (kind === "forecasts") {
    // Every public forecast as first seen, oldest first. The error history a forecast carried is in "detail".
    const rows = await q(
      `SELECT id AS forecast_id, source, subject, value, unit, source_time, first_seen_at, url, detail
       FROM forecasts ORDER BY id LIMIT 50000`,
    );
    const out = rows.map((r) => ({ ...r, first_seen_at_et: fmtET(r.first_seen_at as Date) }));
    return csvResponse(
      `forecasts-${day}.csv`,
      toCsv(["forecast_id", "source", "subject", "value", "unit", "source_time", "first_seen_at", "first_seen_at_et", "url", "detail"], out),
    );
  }

  if (kind === "news") {
    // Every headline and market pair the news desk looked at: when the headline was first seen, the price then,
    // the reading, our estimate, the gap and what followed.
    const rows = await q(
      `SELECT c.id AS check_id, c.checked_at, n.feed, n.title AS headline, n.url AS headline_url, n.published_at AS feed_time,
         n.first_seen_at AS headline_first_seen_at, c.venue, c.market_id, v.title AS market_title, c.stage, c.bears_on, c.is_new,
         c.effect, c.reason, c.price_then, c.price_then_at, c.price_at_check, c.our_prob_yes, c.gap, c.outcome, c.call_id,
         c.ai_model, c.prompt_version, c.rules_version
       FROM news_checks c JOIN news_items n ON n.id = c.news_id JOIN market_versions v ON v.id = c.market_version_id
       ORDER BY c.id LIMIT 100000`,
    );
    const out = rows.map((r) => ({ ...r, headline_first_seen_at_et: fmtET(r.headline_first_seen_at as Date) }));
    return csvResponse(
      `news-${day}.csv`,
      toCsv(
        [
          "check_id", "checked_at", "feed", "headline", "headline_url", "feed_time", "headline_first_seen_at",
          "headline_first_seen_at_et", "venue", "market_id", "market_title", "stage", "bears_on", "is_new", "effect", "reason",
          "price_then", "price_then_at", "price_at_check", "our_prob_yes", "gap", "outcome", "call_id", "ai_model",
          "prompt_version", "rules_version",
        ],
        out,
      ),
    );
  }

  if (kind === "pairs") {
    const rows = await q(
      `SELECT id AS decision_id, decided_at, kalshi_market_id, polyus_market_id, stage, verdict, polarity, same_outcome,
         same_outcome_why, same_rules, same_rules_why, same_deadline, same_deadline_why, residual_risk, summary,
         candidate_score, ai_model, prompt_version, rules_version, inherited_from
       FROM pair_decisions ORDER BY id`,
    );
    return csvResponse(
      `pairs-${day}.csv`,
      toCsv(
        [
          "decision_id", "decided_at", "kalshi_market_id", "polyus_market_id", "stage", "verdict", "polarity",
          "same_outcome", "same_outcome_why", "same_rules", "same_rules_why", "same_deadline", "same_deadline_why",
          "residual_risk", "summary", "candidate_score", "ai_model", "prompt_version", "rules_version", "inherited_from",
        ],
        rows,
      ),
    );
  }

  return new Response("unknown export", { status: 404 });
}
