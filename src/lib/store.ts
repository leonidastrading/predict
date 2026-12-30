import { q, tx } from "@/lib/db";
import { contentHash } from "@/lib/hash";
import { miPolicyTag, normaliseCategory, tradableInMI } from "@/lib/categories";
import type { MiPolicy } from "@/lib/settings";
import type { CatalogueRecord, ResolutionRecord, Snapshot, Venue } from "@/venues/types";

// Writes to the append-only record. Catalogue versions and resolutions are
// written only when content changes; snapshots are always written.

export interface CatalogueResult {
  inserted: number;
  unchanged: number;
}

export function catalogueHashInput(r: CatalogueRecord, category: string, mi: boolean, miTag: string) {
  return {
    title: r.title,
    subtitle: r.subtitle,
    rulesPrimary: r.rulesPrimary,
    rulesSecondary: r.rulesSecondary,
    settlementSources: r.settlementSources,
    contractTermsUrl: r.contractTermsUrl,
    venueCategory: r.venueCategory,
    category,
    mi,
    miTag,
    openTime: r.openTime,
    closeTime: r.closeTime,
    expectedResolveTime: r.expectedResolveTime,
    latestResolveTime: r.latestResolveTime,
    status: r.status,
    feeSchedule: r.feeSchedule,
    raw: r.raw,
  };
}

export async function saveCatalogue(records: CatalogueRecord[], policy: MiPolicy): Promise<CatalogueResult> {
  if (records.length === 0) return { inserted: 0, unchanged: 0 };
  const miTag = miPolicyTag(policy);
  const prepared = records.map((r) => {
    const category = normaliseCategory(r.venue, r.venueCategory, r.title);
    const mi = tradableInMI(category, policy);
    const hash = contentHash(catalogueHashInput(r, category, mi, miTag));
    return { r, category, mi, hash };
  });
  return tx(async (c) => {
    const existing = await c.query<{ venue: string; market_id: string; content_hash: string }>(
      `SELECT venue, market_id, content_hash FROM markets
       WHERE (venue, market_id) IN (SELECT * FROM unnest($1::text[], $2::text[]))`,
      [prepared.map((p) => p.r.venue), prepared.map((p) => p.r.marketId)],
    );
    const known = new Map(existing.rows.map((e) => [`${e.venue}|${e.market_id}`, e.content_hash]));
    const changed = prepared.filter((p) => known.get(`${p.r.venue}|${p.r.marketId}`) !== p.hash);
    const unchangedKeys = prepared.filter((p) => known.get(`${p.r.venue}|${p.r.marketId}`) === p.hash);

    if (changed.length) {
      const rows = changed.map(({ r, category, mi, hash }) => ({
        venue: r.venue,
        market_id: r.marketId,
        event_id: r.eventId,
        series_id: r.seriesId,
        title: r.title,
        subtitle: r.subtitle,
        rules_primary: r.rulesPrimary,
        rules_secondary: r.rulesSecondary,
        settlement_sources: r.settlementSources,
        contract_terms_url: r.contractTermsUrl,
        category,
        venue_category: r.venueCategory,
        is_sports: category === "sports",
        tradable_in_mi: mi,
        mi_policy: miTag,
        open_time: r.openTime,
        close_time: r.closeTime,
        expected_resolve_time: r.expectedResolveTime,
        latest_resolve_time: r.latestResolveTime,
        status: r.status,
        fee_schedule: r.feeSchedule,
        url: r.url,
        raw: r.raw,
        content_hash: hash,
      }));
      const ins = await c.query<{ id: string; venue: string; market_id: string }>(
        `INSERT INTO market_versions (venue, market_id, event_id, series_id, title, subtitle, rules_primary,
           rules_secondary, settlement_sources, contract_terms_url, category, venue_category, is_sports,
           tradable_in_mi, mi_policy, open_time, close_time, expected_resolve_time, latest_resolve_time,
           status, fee_schedule, url, raw, content_hash)
         SELECT venue, market_id, event_id, series_id, title, subtitle, rules_primary, rules_secondary,
           settlement_sources, contract_terms_url, category, venue_category, is_sports, tradable_in_mi,
           mi_policy, open_time, close_time, expected_resolve_time, latest_resolve_time, status,
           fee_schedule, url, raw, content_hash
         FROM jsonb_populate_recordset(NULL::market_versions, $1::jsonb)
         RETURNING id, venue, market_id`,
        [JSON.stringify(rows)],
      );
      const idByKey = new Map(ins.rows.map((x) => [`${x.venue}|${x.market_id}`, x.id]));
      const idx = changed.map(({ r, category, mi, hash }) => ({
        venue: r.venue,
        market_id: r.marketId,
        latest_version_id: idByKey.get(`${r.venue}|${r.marketId}`),
        content_hash: hash,
        title: r.title,
        category,
        is_sports: category === "sports",
        tradable_in_mi: mi,
        status: r.status,
        close_time: r.closeTime,
      }));
      await c.query(
        `INSERT INTO markets (venue, market_id, latest_version_id, content_hash, title, category, is_sports,
           tradable_in_mi, status, close_time, last_seen_at)
         SELECT venue, market_id, latest_version_id, content_hash, title, category, is_sports, tradable_in_mi,
           status, close_time, now()
         FROM jsonb_populate_recordset(NULL::markets, $1::jsonb)
         ON CONFLICT (venue, market_id) DO UPDATE SET
           latest_version_id = EXCLUDED.latest_version_id, content_hash = EXCLUDED.content_hash,
           title = EXCLUDED.title, category = EXCLUDED.category, is_sports = EXCLUDED.is_sports,
           tradable_in_mi = EXCLUDED.tradable_in_mi, status = EXCLUDED.status,
           close_time = EXCLUDED.close_time, last_seen_at = now()`,
        [JSON.stringify(idx)],
      );
    }
    if (unchangedKeys.length) {
      await c.query(
        `UPDATE markets SET last_seen_at = now()
         WHERE (venue, market_id) IN (SELECT * FROM unnest($1::text[], $2::text[]))`,
        [unchangedKeys.map((p) => p.r.venue), unchangedKeys.map((p) => p.r.marketId)],
      );
    }
    return { inserted: changed.length, unchanged: unchangedKeys.length };
  }, { label: "saveCatalogue", retry: true });
}

/** What counts as "the price changed": prices, depth and status, not volume. */
export function snapshotSig(s: Snapshot): string {
  return contentHash([s.yesBid, s.yesAsk, s.noBid, s.noAsk, s.lastPrice, s.yesBidSize, s.yesAskSize, s.yesBids, s.yesAsks, s.status]);
}

export interface SaveSnapshotOptions {
  /** Write only when the price differs from the last stored snapshot of the same source... */
  onlyIfChanged?: boolean;
  /** ...or when the last stored one is older than this (a check-in, so gaps are visible). */
  heartbeatMs?: number;
}

export const LIST_HEARTBEAT_MS = 6 * 3600_000;
export const BOOK_HEARTBEAT_MS = 3600_000;

/**
 * Append price snapshots. With onlyIfChanged, an unchanged read is not stored
 * again; the market's price at any moment is its latest snapshot at or before
 * that moment, and snapshot_passes / job_runs prove the reads happened.
 * Returns the number of rows written.
 */
export async function saveSnapshots(snaps: Snapshot[], opts: SaveSnapshotOptions = {}): Promise<number> {
  if (snaps.length === 0) return 0;
  const sigs = snaps.map(snapshotSig);
  return tx(async (c) => {
    let keep = snaps.map((_, i) => i);
    if (opts.onlyIfChanged) {
      const prev = await c.query<{ venue: string; market_id: string; list_sig: string | null; list_sig_at: Date | null; book_sig: string | null; book_sig_at: Date | null }>(
        `SELECT venue, market_id, list_sig, list_sig_at, book_sig, book_sig_at FROM markets
         WHERE (venue, market_id) IN (SELECT * FROM unnest($1::text[], $2::text[]))`,
        [snaps.map((x) => x.venue), snaps.map((x) => x.marketId)],
      );
      const byKey = new Map(prev.rows.map((r) => [`${r.venue}|${r.market_id}`, r]));
      const hb = opts.heartbeatMs ?? Infinity;
      keep = keep.filter((i) => {
        const sn = snaps[i]!;
        const p = byKey.get(`${sn.venue}|${sn.marketId}`);
        if (!p) return true;
        const sig = sn.source === "list" ? p.list_sig : p.book_sig;
        const at = sn.source === "list" ? p.list_sig_at : p.book_sig_at;
        if (sig !== sigs[i]) return true;
        return !at || sn.readAt.getTime() - new Date(at).getTime() >= hb;
      });
    }
    const rows = keep.map((i) => {
      const s = snaps[i]!;
      return {
        venue: s.venue,
        market_id: s.marketId,
        read_at: s.readAt.toISOString(),
        source: s.source,
        yes_bid: s.yesBid,
        yes_ask: s.yesAsk,
        no_bid: s.noBid,
        no_ask: s.noAsk,
        last_price: s.lastPrice,
        yes_bid_size: s.yesBidSize,
        yes_ask_size: s.yesAskSize,
        yes_bids: s.yesBids,
        yes_asks: s.yesAsks,
        volume: s.volume,
        volume_24h: s.volume24h,
        open_interest: s.openInterest,
        status: s.status,
      };
    });
    if (rows.length) {
      await c.query(
        `INSERT INTO price_snapshots (venue, market_id, read_at, source, yes_bid, yes_ask, no_bid, no_ask,
           last_price, yes_bid_size, yes_ask_size, yes_bids, yes_asks, volume, volume_24h, open_interest, status)
         SELECT venue, market_id, read_at, source, yes_bid, yes_ask, no_bid, no_ask, last_price, yes_bid_size,
           yes_ask_size, yes_bids, yes_asks, volume, volume_24h, open_interest, status
         FROM jsonb_populate_recordset(NULL::price_snapshots, $1::jsonb)`,
        [JSON.stringify(rows)],
      );
      const written = keep.map((i) => ({ venue: snaps[i]!.venue, market_id: snaps[i]!.marketId, source: snaps[i]!.source, sig: sigs[i], at: snaps[i]!.readAt.toISOString() }));
      await c.query(
        `UPDATE markets m SET
           list_sig = CASE WHEN w.source = 'list' THEN w.sig ELSE m.list_sig END,
           list_sig_at = CASE WHEN w.source = 'list' THEN w.at::timestamptz ELSE m.list_sig_at END,
           book_sig = CASE WHEN w.source = 'book' THEN w.sig ELSE m.book_sig END,
           book_sig_at = CASE WHEN w.source = 'book' THEN w.at::timestamptz ELSE m.book_sig_at END
         FROM jsonb_to_recordset($1::jsonb) AS w(venue text, market_id text, source text, sig text, at text)
         WHERE m.venue = w.venue AND m.market_id = w.market_id`,
        [JSON.stringify(written)],
      );
    }
    // Every read (written or not) updates freshness and volume on the index.
    const reads = snaps.map((s) => ({ venue: s.venue, market_id: s.marketId, at: s.readAt.toISOString(), v: s.volume24h }));
    await c.query(
      `UPDATE markets m SET last_snapshot_at = GREATEST(COALESCE(m.last_snapshot_at, r.at::timestamptz), r.at::timestamptz),
         last_volume_24h = COALESCE(r.v, m.last_volume_24h)
       FROM jsonb_to_recordset($1::jsonb) AS r(venue text, market_id text, at text, v numeric)
       WHERE m.venue = r.venue AND m.market_id = r.market_id`,
      [JSON.stringify(reads)],
    );
    return rows.length;
  }, { label: "saveSnapshots", retry: true });
}

/**
 * Always write this order-book snapshot and return its id. Used at the moment
 * of a call, so the call points at the exact read it was made on (even when
 * the book had not changed since the last logged snapshot).
 */
export async function saveCallSnapshot(s: Snapshot): Promise<number> {
  if (s.source !== "book") throw new Error("a call snapshot must be an order-book read");
  return tx(async (c) => {
    const ins = await c.query<{ id: string }>(
      `INSERT INTO price_snapshots (venue, market_id, read_at, source, yes_bid, yes_ask, no_bid, no_ask,
         last_price, yes_bid_size, yes_ask_size, yes_bids, yes_asks, volume, volume_24h, open_interest, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING id`,
      [
        s.venue, s.marketId, s.readAt, s.source, s.yesBid, s.yesAsk, s.noBid, s.noAsk, s.lastPrice, s.yesBidSize,
        s.yesAskSize, JSON.stringify(s.yesBids ?? []), JSON.stringify(s.yesAsks ?? []), s.volume, s.volume24h,
        s.openInterest, s.status,
      ],
    );
    await c.query(
      `UPDATE markets SET book_sig = $3, book_sig_at = $4,
         last_snapshot_at = GREATEST(COALESCE(last_snapshot_at, $4), $4)
       WHERE venue = $1 AND market_id = $2`,
      [s.venue, s.marketId, snapshotSig(s), s.readAt],
    );
    return Number(ins.rows[0]!.id);
  });
}

export async function recordPass(venue: string, source: string, startedAt: string, marketsRead: number, written: number) {
  await q(
    "INSERT INTO snapshot_passes (venue, source, started_at, finished_at, markets_read, snapshots_written) VALUES ($1,$2,$3,now(),$4,$5)",
    [venue, source, startedAt, marketsRead, written],
  );
}

/** Writes a resolution only if it differs from the latest one seen for that market. */
export async function saveResolution(r: ResolutionRecord): Promise<boolean> {
  return tx(async (c) => {
    const last = await c.query<{ outcome: string; settlement_value: string | null }>(
      `SELECT outcome, settlement_value FROM resolutions WHERE venue = $1 AND market_id = $2
       ORDER BY seen_at DESC, id DESC LIMIT 1`,
      [r.venue, r.marketId],
    );
    const prev = last.rows[0];
    const same =
      prev &&
      prev.outcome === r.outcome &&
      (prev.settlement_value === null ? r.settlementValue === null : Number(prev.settlement_value) === r.settlementValue);
    if (same) return false;
    await c.query(
      `INSERT INTO resolutions (venue, market_id, outcome, settlement_value, resolved_at, source, venue_status, raw)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [r.venue, r.marketId, r.outcome, r.settlementValue, r.resolvedAt, r.source, r.venueStatus, JSON.stringify(r.raw)],
    );
    // A disputed result is not final.
    await c.query("UPDATE markets SET resolved = $1 WHERE venue = $2 AND market_id = $3", [
      r.outcome !== "disputed",
      r.venue,
      r.marketId,
    ]);
    return true;
  });
}

export async function saveSeries(venue: Venue, seriesId: string, raw: Record<string, unknown>): Promise<boolean> {
  const hash = contentHash(raw);
  const last = await q<{ content_hash: string }>(
    "SELECT content_hash FROM series_versions WHERE venue = $1 AND series_id = $2 ORDER BY id DESC LIMIT 1",
    [venue, seriesId],
  );
  if (last[0]?.content_hash === hash) return false;
  await q("INSERT INTO series_versions (venue, series_id, raw, content_hash) VALUES ($1,$2,$3,$4)", [
    venue,
    seriesId,
    JSON.stringify(raw),
    hash,
  ]);
  return true;
}

export async function latestSeries(venue: Venue, ids: string[]): Promise<Map<string, Record<string, unknown>>> {
  if (ids.length === 0) return new Map();
  const rows = await q<{ series_id: string; raw: Record<string, unknown> }>(
    `SELECT DISTINCT ON (series_id) series_id, raw FROM series_versions
     WHERE venue = $1 AND series_id = ANY($2::text[]) ORDER BY series_id, id DESC`,
    [venue, ids],
  );
  return new Map(rows.map((r) => [r.series_id, r.raw]));
}
