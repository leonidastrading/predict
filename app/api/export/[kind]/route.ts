import { type NextRequest } from "next/server";
import { q } from "@/lib/db";
import { csvResponse, toCsv } from "@/lib/csv";
import { etDay, fmtET } from "@/lib/time";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

// CSV exports. Basic auth is enforced by proxy.ts for every path here.
// Calls, the ledger and the paper book are added with those tables in step 2.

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

  return new Response("unknown export", { status: 404 });
}
