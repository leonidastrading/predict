import { type NextRequest } from "next/server";
import { q } from "@/lib/db";
import { csvResponse, toCsv } from "@/lib/csv";
import { buildLedger } from "@/lib/ledger";
import { loadNotes } from "@/lib/calls";
import { etDay, fmtET } from "@/lib/time";
import { loadOdds, oddsStatus, whatIfPnl } from "@/desks/odds/score";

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
  "reference_fill_pnl", "edge_after_fees", "trial", "rules_version", "hit", "entry_price", "closing_yes_mid",
  "closing_read_at", "closing_line_value", "no_closing_line_because", "latest_yes_mid", "latest_read_at",
  "move_since_call", "luck_group",
  "best_exit_at", "best_exit_bid", "best_exit_contracts_sellable", "best_exit_depth_shown", "best_exit_pnl",
  "worst_exit_at", "worst_exit_bid", "worst_exit_contracts_sellable", "worst_exit_depth_shown", "worst_exit_pnl",
  "take_profit_applies", "take_profit_at", "take_profit_bid", "take_profit_sold", "take_profit_held", "take_profit_pnl",
];
const SCOREBOARD_COLS = [
  "desk", "baseline", "calls", "repeats", "scored", "waiting", "not_scored", "brier_ours", "brier_market",
  "log_loss_ours", "log_loss_market", "beat_market", "hits", "hit_rate", "closing_line_calls", "closing_line_value_mean",
  "closed_above_paid", "move_so_far_calls", "move_so_far_mean", "luck_calls", "luck_groups", "luck_our_return",
  "luck_random_did_as_well", "luck_tries", "luck_verdict", "earlier_calls", "earlier_from", "earlier_to",
  "earlier_brier_ours", "earlier_brier_market", "earlier_hit_rate", "earlier_ref_pnl", "later_calls", "later_from",
  "later_to", "later_brier_ours", "later_brier_market", "later_hit_rate", "later_ref_pnl", "ref_resolved", "ref_staked",
  "ref_pnl", "book_positions_open", "book_positions_closed", "book_staked", "book_fees", "book_pnl",
  "take_profit_calls", "take_profit_sold", "take_profit_pnl", "take_profit_hold_pnl", "take_profit_sold_waiting", "as_of",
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

  if (kind === "calls" || kind === "ledger" || kind === "book" || kind === "scoreboard" || kind === "calibration") {
    const l = await buildLedger({ exits: kind === "ledger" || kind === "scoreboard" });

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
        trial: c.trial, rules_version: c.rulesVersion, hit: c.hit ?? "", entry_price: c.entryPrice ?? "",
        closing_yes_mid: c.closeYesMid ?? "", closing_read_at: c.closeReadAt ?? "", closing_line_value: c.clv ?? "",
        no_closing_line_because: c.clvReason, latest_yes_mid: c.latestYesMid ?? "", latest_read_at: c.latestReadAt ?? "",
        move_since_call: c.moveSoFar ?? "", luck_group: c.luckGroup,
        best_exit_at: c.bestExit?.at ?? null, best_exit_bid: c.bestExit?.bid ?? null,
        best_exit_contracts_sellable: c.bestExit?.sold ?? null, best_exit_depth_shown: c.bestExit?.depthKnown ?? null,
        best_exit_pnl: c.bestExit?.pnl ?? null,
        worst_exit_at: c.worstExit?.at ?? null, worst_exit_bid: c.worstExit?.bid ?? null,
        worst_exit_contracts_sellable: c.worstExit?.sold ?? null, worst_exit_depth_shown: c.worstExit?.depthKnown ?? null,
        worst_exit_pnl: c.worstExit?.pnl ?? null,
        take_profit_applies: c.takeProfitApplies,
        take_profit_at: c.takeProfit?.exit.at ?? null, take_profit_bid: c.takeProfit?.exit.bid ?? null,
        take_profit_sold: c.takeProfit?.exit.sold ?? null, take_profit_held: c.takeProfit?.held ?? null,
        take_profit_pnl: c.takeProfit?.pnl ?? null,
      }));
      return csvResponse(`ledger-${day}.csv`, toCsv(LEDGER_COLS, rows));
    }

    if (kind === "scoreboard") {
      // One row per desk: every measure on the Scoreboard, from the same ledger.
      const rows = l.desks.map((d) => ({
        desk: d.desk, baseline: d.baseline, calls: d.calls, repeats: d.repeats, scored: d.scored, waiting: d.waiting,
        not_scored: Object.entries(d.unscored).map(([r, n]) => `${n} ${r}`).join("; "), brier_ours: d.brierOurs ?? "",
        brier_market: d.brierMarket ?? "", log_loss_ours: d.logLossOurs ?? "", log_loss_market: d.logLossMarket ?? "",
        beat_market: d.beatMarket ?? "", hits: d.hits, hit_rate: d.hitRate ?? "", closing_line_calls: d.clvCalls,
        closing_line_value_mean: d.clvMean ?? "", closed_above_paid: d.clvBeat ?? "", move_so_far_calls: d.moveCalls,
        move_so_far_mean: d.moveMean ?? "", luck_calls: d.luck?.calls ?? "", luck_groups: d.luck?.groups ?? "",
        luck_our_return: d.luck?.ourReturn ?? "", luck_random_did_as_well: d.luck?.share ?? "", luck_tries: d.luck?.tries ?? "",
        luck_verdict: d.luck?.verdict ?? d.luckNote, earlier_calls: d.halves?.earlier.calls ?? "",
        earlier_from: d.halves?.earlier.from ?? "", earlier_to: d.halves?.earlier.to ?? "",
        earlier_brier_ours: d.halves?.earlier.brierOurs ?? "", earlier_brier_market: d.halves?.earlier.brierMarket ?? "",
        earlier_hit_rate: d.halves?.earlier.hitRate ?? "", earlier_ref_pnl: d.halves?.earlier.refPnl ?? "",
        later_calls: d.halves?.later.calls ?? "", later_from: d.halves?.later.from ?? "", later_to: d.halves?.later.to ?? "",
        later_brier_ours: d.halves?.later.brierOurs ?? "", later_brier_market: d.halves?.later.brierMarket ?? "",
        later_hit_rate: d.halves?.later.hitRate ?? "", later_ref_pnl: d.halves?.later.refPnl ?? "",
        ref_resolved: d.refResolved, ref_staked: d.refStaked, ref_pnl: d.refPnl, book_positions_open: d.positionsOpen,
        book_positions_closed: d.positionsClosed, book_staked: d.staked, book_fees: d.fees, book_pnl: d.pnl,
        take_profit_calls: d.takeProfit?.calls ?? "", take_profit_sold: d.takeProfit?.triggered ?? "",
        take_profit_pnl: d.takeProfit?.pnl ?? "", take_profit_hold_pnl: d.takeProfit?.holdPnl ?? "",
        take_profit_sold_waiting: d.takeProfit?.soldWaiting ?? "", as_of: l.asOf,
      }));
      return csvResponse(`scoreboard-${day}.csv`, toCsv(SCOREBOARD_COLS, rows));
    }

    if (kind === "calibration") {
      // The calibration charts' numbers: one row per desk, series and bin.
      const rows = l.desks.flatMap((d) =>
        (["ours", "market"] as const).flatMap((series) =>
          d.calibration[series].map((b) => ({
            desk: d.desk, series, bin_from: b.lo, bin_to: b.hi, calls: b.n, mean_forecast_yes: b.meanForecast,
            yes_happened: b.observed,
          })),
        ),
      );
      return csvResponse(
        `calibration-${day}.csv`,
        toCsv(["desk", "series", "bin_from", "bin_to", "calls", "mean_forecast_yes", "yes_happened"], rows),
      );
    }

    // The paper book under the current settings: one row per leg of each position, then ideas not taken.
    const bookCols = {
      book_position_dollars: l.book.positionDollars,
      book_max_new_per_day: l.book.maxNewPerDay,
      book_starting_cash: l.book.startingCash,
      book_min_edge: l.book.minEdge,
      book_max_open: l.book.maxOpen,
      book_max_per_release: l.book.maxPerRelease,
    };
    const rows: Record<string, unknown>[] = [];
    for (const p of l.positions) {
      for (const leg of p.legs) {
        rows.push({
          position: p.key, desk: p.desk, opened_at: p.openedAt, opened_at_et: fmtET(p.openedAt), status: p.status,
          call_id: leg.callId, venue: leg.venue, market_id: leg.marketId, title: leg.title, side: leg.side,
          contracts: leg.contracts, avg_price: leg.avgPrice, cost: leg.cost, fee: leg.fee, outcome: leg.outcome ?? "",
          leg_payout: leg.payout ?? "", position_cost: p.cost, position_fees: p.fees, position_payout: p.payout ?? "",
          position_pnl: p.pnl ?? "", closed_at: p.closedAt ?? "", not_taken_because: "", ...bookCols,
        });
      }
    }
    for (const s of l.skipped) {
      rows.push({
        position: s.key, desk: s.desk, opened_at: s.at, opened_at_et: fmtET(s.at), status: "not taken",
        call_id: s.callIds.join(" "), not_taken_because: s.reason, ...bookCols,
      });
    }
    const cols = [
      "position", "desk", "opened_at", "opened_at_et", "status", "call_id", "venue", "market_id", "title", "side",
      "contracts", "avg_price", "cost", "fee", "outcome", "leg_payout", "position_cost", "position_fees",
      "position_payout", "position_pnl", "closed_at", "not_taken_because", ...Object.keys(bookCols),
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

  if (kind === "odds") {
    // The AI odds log: every forecast as logged, with the venue's result once there is one.
    const now = new Date();
    const rows = (await loadOdds()).reverse().map((r) => ({
      forecast_id: r.id, made_at: r.madeAt, made_at_et: fmtET(r.madeAt), venue: r.venue, market_id: r.marketId, title: r.title,
      detail: r.subtitle, category: r.category, close_time: r.closeTime, ai_prob_yes: r.ourProbYes, market_yes_bid: r.yesBid,
      market_yes_ask: r.yesAsk, market_prob_yes: r.marketProbYes, confidence: r.confidence, saw_market_odds: r.sawMarketOdds,
      why: r.why, searches: r.searches, what_if_side: r.whatIf?.side, what_if_contracts: r.whatIf?.contracts,
      what_if_avg_price: r.whatIf?.avgPrice, what_if_cost: r.whatIf?.cost, what_if_fee: r.whatIf?.fee, no_bet_because: r.noBetBecause,
      status: oddsStatus(r, now), outcome: r.outcome,
      what_if_pnl: r.whatIf && oddsStatus(r, now) === "scored" ? whatIfPnl(r.whatIf, r.outcome as "yes" | "no") : null,
      ai_model: r.aiModel, version: r.version, cost_usd: r.costUsd,
    }));
    return csvResponse(
      `ai-odds-${day}.csv`,
      toCsv(
        [
          "forecast_id", "made_at", "made_at_et", "venue", "market_id", "title", "detail", "category", "close_time", "ai_prob_yes",
          "market_yes_bid", "market_yes_ask", "market_prob_yes", "confidence", "saw_market_odds", "why", "searches", "what_if_side",
          "what_if_contracts", "what_if_avg_price", "what_if_cost", "what_if_fee", "no_bet_because", "status", "outcome",
          "what_if_pnl", "ai_model", "version", "cost_usd",
        ],
        rows,
      ),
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
