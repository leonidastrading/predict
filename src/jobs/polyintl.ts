import { q } from "@/lib/db";
import { saveForecast } from "@/lib/forecasts";
import { num } from "@/lib/num";
import { logLine } from "@/lib/log";
import { loadState, runJob, type JobContext, type JobResult } from "@/jobs/runner";
import { loadWatchedForCrowds } from "@/jobs/crowds";
import { POLYINTL_RULES, fetchGammaPage, matchIntl, parseGamma, type IntlQuestion } from "@/sources/polyintl";

// International Polymarket as a reference price, logged only (never a venue
// for calls: US users cannot trade there). Each hour the busiest open markets
// are read, matched by text to the watched Kalshi and Polymarket US markets,
// and logged beside each market's own midpoint. A text match is not a checked
// match: the matched question and its score are logged so it can be judged.
// A new row is written only when their price, the matched question or how
// the price was read changes (the bid, ask and our own midpoint are not kept,
// so an unchanged price is not logged again every hour).

export const POLYINTL_SOURCE = "crowd.polyintl";

export async function polyIntlJob(ctx: JobContext): Promise<JobResult> {
  const last = typeof ctx.state.lastRunAt === "number" ? ctx.state.lastRunAt : 0;
  if (Date.now() - last < POLYINTL_RULES.everyHours * 3600_000 * 0.9) return { outcome: "skipped", processed: 0, note: "read in the last hour" };
  await ctx.saveState({ lastRunAt: Date.now() });
  const opts = { deadline: ctx.deadline - 3000, onRetry: ctx.onRetry, retries: 1 };
  const errors: string[] = [];
  const intl: IntlQuestion[] = [];
  let read = 0;
  for (let page = 0; page < POLYINTL_RULES.pages; page++) {
    if (!ctx.hasTime(10_000)) break;
    try {
      const rows = await fetchGammaPage(page * 100, opts);
      read += rows.length;
      intl.push(...parseGamma(rows));
      if (rows.length < 100) break;
    } catch (e) {
      errors.push(e instanceof Error ? e.message : String(e));
      break;
    }
  }
  const unique = [...new Map(intl.map((x) => [x.id, x])).values()];
  const { docs, mids } = await loadWatchedForCrowds();
  const matches = matchIntl(docs, unique);
  let logged = 0;
  let fresh = 0;
  const saved: string[] = [];
  const flags: { market: string; theirs: string; theirP: number; mid: number }[] = [];
  for (const [key, m] of matches) {
    if (!ctx.hasTime(3000)) break;
    const mid = mids.get(key) ?? null;
    const { isNew } = await saveForecast({
      source: POLYINTL_SOURCE,
      subject: key,
      value: m.q.p,
      unit: "international Polymarket's chance of YES (text match, not checked)",
      detail: {
        question: m.q.text,
        questionId: m.q.id,
        matchScore: m.score,
        basis: m.q.basis,
        theirClose: m.q.closeTime?.toISOString() ?? null,
      },
      url: m.q.url,
      sourceTime: null,
    });
    logged += 1;
    saved.push(key);
    if (isNew) fresh += 1;
    if (mid !== null && Math.abs(m.q.p - mid) >= POLYINTL_RULES.flagAt) flags.push({ market: key, theirs: m.q.text.slice(0, 80), theirP: m.q.p, mid });
  }
  await ctx.saveState({ lastRunAt: Date.now(), lastMatched: saved });
  flags.sort((a, b) => Math.abs(b.theirP - b.mid) - Math.abs(a.theirP - a.mid));
  logLine({ polyintl: { read, yesNoQuestions: unique.length, matched: logged, differences: flags.slice(0, 10) } });
  const detail = { marketsRead: read, yesNoQuestions: unique.length, watched: docs.length, matched: logged, newOrChanged: fresh, differences: flags.length, errors: errors.length, sampleErrors: errors.slice(0, 3) };
  return {
    outcome: "done",
    processed: logged,
    note: `${read} international market(s) read, ${logged} matched to watched markets, ${flags.length} differing by 10 points or more`,
    health: [{ source: "crowds.polyintl", ok: errors.length === 0 || read > 0, error: errors.length ? errors.join(" | ") : undefined, detail }],
  };
}

export const runPolyIntl = () => runJob("crowds.polyintl", ["crowds.polyintl"], polyIntlJob, 50_000);

export interface IntlComparison {
  venue: string;
  marketId: string;
  title: string;
  ourMid: number | null;
  ourReadAt: Date | null;
  theirP: number;
  theirQuestion: string;
  theirUrl: string | null;
  matchScore: number | null;
  seenAt: Date;
}

/**
 * The international price of each watched market matched on the job's last
 * run, with the market's own latest midpoint. For display only.
 */
export async function intlComparisons(): Promise<{ runAt: Date | null; rows: IntlComparison[] }> {
  const state = await loadState("crowds.polyintl");
  const matched = Array.isArray(state.lastMatched) ? (state.lastMatched as string[]) : [];
  const runAt = typeof state.lastRunAt === "number" ? new Date(state.lastRunAt) : null;
  if (matched.length === 0) return { runAt, rows: [] };
  const rows = await q<{
    subject: string; value: string; detail: Record<string, unknown>; url: string | null; first_seen_at: Date;
    title: string | null; yes_bid: string | null; yes_ask: string | null; read_at: Date | null;
  }>(
    `WITH latest AS (
       SELECT DISTINCT ON (subject) subject, value, detail, url, first_seen_at FROM forecasts
       WHERE source = $1 AND subject = ANY($2::text[]) ORDER BY subject, id DESC
     )
     SELECT l.*, v.title, ps.yes_bid, ps.yes_ask, ps.read_at
     FROM latest l
     JOIN markets m ON m.venue || ':' || m.market_id = l.subject AND m.watched AND NOT m.resolved
     JOIN market_versions v ON v.id = m.latest_version_id
     LEFT JOIN LATERAL (SELECT yes_bid, yes_ask, read_at FROM price_snapshots p WHERE p.venue = m.venue AND p.market_id = m.market_id ORDER BY read_at DESC LIMIT 1) ps ON true
     WHERE l.value IS NOT NULL`,
    [POLYINTL_SOURCE, matched],
  );
  return { runAt, rows: rows.map((r) => {
    const b = num(r.yes_bid);
    const a = num(r.yes_ask);
    const i = r.subject.indexOf(":");
    return {
      venue: r.subject.slice(0, i),
      marketId: r.subject.slice(i + 1),
      title: r.title ?? r.subject,
      ourMid: b !== null && a !== null && b > 0 && a < 1 ? (b + a) / 2 : null,
      ourReadAt: r.read_at ? new Date(r.read_at) : null,
      theirP: Number(r.value),
      theirQuestion: String(r.detail.question ?? ""),
      theirUrl: r.url,
      matchScore: typeof r.detail.matchScore === "number" ? r.detail.matchScore : null,
      seenAt: new Date(r.first_seen_at),
    };
  }) };
}
