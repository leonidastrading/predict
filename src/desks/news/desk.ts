import { RUN_SLACK_MINUTES } from "@/lib/schedule";
import { q, tx } from "@/lib/db";
import { aiStructured, type AiFailure } from "@/lib/ai";
import { errorText, logFallback } from "@/lib/health";
import { sha256 } from "@/lib/hash";
import { OutOfTime, type GetOptions } from "@/lib/http";
import { clipText, logLine } from "@/lib/log";
import { num, pct } from "@/lib/num";
import { getSettings } from "@/lib/settings";
import { marketProbYes } from "@/rules/scoring";
import { rulesVersion } from "@/rules/version";
import { matchNews } from "@/desks/news/match";
import {
  NEWS_AI_RULES, NEWS_FINAL_PROMPT_VERSION, NEWS_FINAL_SYSTEM, NEWS_TRIAGE_PROMPT_VERSION, NEWS_TRIAGE_SYSTEM, NewsFinalSchema,
  NewsTriageSchema, newsFinalText, newsTriageText, type Headline, type NewsMarketText,
} from "@/desks/news/prompts";
import { NEWS_FEEDS, NEWS_RULES, shiftedProb, type Effect } from "@/desks/news/rules";
import { callCandidates, type SideChoice } from "@/desks/single";
import { fetchFeed, type FeedItem } from "@/sources/rss";
import { alpacaMissing, fetchAlpacaNews } from "@/sources/apis";
import type { Snapshot } from "@/venues/types";

// The news reaction desk. It logs headlines from public feeds the moment they
// are first seen, pairs fresh ones with watched markets by plain text
// matching, has a cheap AI pass throw out the coincidences and a careful one
// say which way the news points, and records for every pair it looked at:
// when the headline came out, the market's price then, our estimate and the
// gap. A call follows only when the estimate beats the live price by more
// than fees and the smallest edge, and only while the news is still fresh.

const DESK = NEWS_RULES.desk;
const FEED_NAME = new Map<string, string>(NEWS_FEEDS.map((f) => [f.key, f.name]));

// ---- reading the feeds ----

export interface FeedRead {
  feeds: number;
  read: number;
  itemsSeen: number;
  itemsNew: number;
  fresh: number;
  queued: number;
  errors: string[];
}

interface NewRow {
  id: string;
  title: string;
  summary: string | null;
  published_at: Date | null;
  first_seen_at: Date;
}

/** Store the items of one feed; returns the ones not seen before. */
export async function saveFeedItems(feed: string, items: FeedItem[]): Promise<NewRow[]> {
  if (items.length === 0) return [];
  const rows = items.map((i) => ({
    feed,
    item_key: sha256(i.key),
    title: i.title,
    summary: i.summary,
    url: i.url,
    published_at: i.publishedAt ? i.publishedAt.toISOString() : null,
  }));
  return q<NewRow>(
    `INSERT INTO news_items (feed, item_key, title, summary, url, published_at)
     SELECT x.feed, x.item_key, x.title, x.summary, x.url, x.published_at
     FROM jsonb_to_recordset($1::jsonb) AS x(feed text, item_key text, title text, summary text, url text, published_at timestamptz)
     ON CONFLICT (feed, item_key) DO NOTHING
     RETURNING id, title, summary, published_at, first_seen_at`,
    [JSON.stringify(rows)],
  );
}

/** A headline is fresh when the feed's own time for it is close to when we first saw it. */
export function isFresh(publishedAt: Date | null, firstSeenAt: Date): boolean {
  if (!publishedAt) return false;
  const lag = firstSeenAt.getTime() - publishedAt.getTime();
  // A feed time a little in the future (clock differences) still counts.
  return lag <= NEWS_RULES.freshWithinMinutes * 60_000 && lag >= -10 * 60_000;
}

interface UniverseRow {
  venue: "kalshi" | "polyus";
  market_id: string;
  title: string;
  subtitle: string | null;
}

async function universe(): Promise<UniverseRow[]> {
  return q<UniverseRow>(
    `SELECT m.venue, m.market_id, v.title, v.subtitle
     FROM markets m JOIN market_versions v ON v.id = m.latest_version_id
     WHERE m.watched AND m.tradable_in_mi AND NOT m.resolved
       AND (m.status IS NULL OR m.status IN ('active','open','MARKET_STATUS_OPEN'))
       AND (m.close_time IS NULL OR m.close_time > now())`,
  );
}

/**
 * Read every feed, log new items, and queue fresh ones against the watched
 * markets they could be about. A feed that fails is reported; the others are
 * still read.
 */
export async function readFeeds(opts: GetOptions, hasTime: () => boolean): Promise<FeedRead> {
  const out: FeedRead = { feeds: NEWS_FEEDS.length, read: 0, itemsSeen: 0, itemsNew: 0, fresh: 0, queued: 0, errors: [] };
  const fresh: NewRow[] = [];
  // Alpaca's news API joins the feeds once its keys are set in Vercel.
  const sources: { key: string; name: string; read: () => Promise<FeedItem[]> }[] = NEWS_FEEDS.map((f) => ({
    key: f.key,
    name: f.name,
    read: () => fetchFeed(f.url, opts),
  }));
  if (alpacaMissing().length === 0) sources.push({ key: "alpaca", name: "Alpaca news API", read: () => fetchAlpacaNews(opts) });
  out.feeds = sources.length;
  for (const f of sources) {
    if (!hasTime()) break;
    try {
      const items = await f.read();
      out.read += 1;
      out.itemsSeen += items.length;
      const added = await saveFeedItems(f.key, items);
      out.itemsNew += added.length;
      for (const a of added) if (isFresh(a.published_at ? new Date(a.published_at) : null, new Date(a.first_seen_at))) fresh.push(a);
    } catch (e) {
      if (e instanceof OutOfTime) throw e;
      out.errors.push(`${f.name}: ${errorText(e)}`);
    }
  }
  out.fresh = fresh.length;
  if (fresh.length === 0) return out;

  const markets = await universe();
  const cands = matchNews(
    fresh.map((n) => ({ id: Number(n.id), text: `${n.title} ${n.summary ?? ""}` })),
    markets.map((m) => ({ key: `${m.venue}|${m.market_id}`, text: `${m.title} ${m.subtitle ?? ""}` })),
  );
  if (cands.length) {
    const rows = cands.map((c) => {
      const [venue, ...rest] = c.marketKey.split("|");
      return { news_id: c.newsId, venue, market_id: rest.join("|"), score: c.score };
    });
    const ins = await q(
      `INSERT INTO news_queue (news_id, venue, market_id, stage, score)
       SELECT x.news_id, x.venue, x.market_id, 'triage', x.score
       FROM jsonb_to_recordset($1::jsonb) AS x(news_id bigint, venue text, market_id text, score numeric)
       ON CONFLICT DO NOTHING RETURNING news_id`,
      [JSON.stringify(rows)],
    );
    out.queued = ins.length;
  }
  return out;
}

// ---- the AI readings ----

interface QueueRow {
  news_id: string;
  venue: "kalshi" | "polyus";
  market_id: string;
  score: string;
  feed: string;
  n_title: string;
  n_summary: string | null;
  n_url: string | null;
  published_at: Date | null;
  first_seen_at: Date;
  version_id: string;
  m_title: string;
  m_subtitle: string | null;
  rules_primary: string | null;
  rules_secondary: string | null;
  close_time: Date | null;
}

const QUEUE_SELECT = `
  SELECT nq.news_id, nq.venue, nq.market_id, nq.score::text, n.feed, n.title AS n_title, n.summary AS n_summary, n.url AS n_url,
    n.published_at, n.first_seen_at, v.id AS version_id, v.title AS m_title, v.subtitle AS m_subtitle, v.rules_primary,
    v.rules_secondary, v.close_time
  FROM news_queue nq
  JOIN news_items n ON n.id = nq.news_id
  JOIN markets m ON m.venue = nq.venue AND m.market_id = nq.market_id
  JOIN market_versions v ON v.id = m.latest_version_id`;
const retryable = `(nq.last_attempt_at IS NULL OR nq.last_attempt_at < now() - make_interval(mins => ${NEWS_RULES.retryAfterMinutes - RUN_SLACK_MINUTES}))`;

const headlineOf = (r: QueueRow): Headline => ({
  title: r.n_title,
  summary: r.n_summary,
  feedName: FEED_NAME.get(r.feed) ?? r.feed,
  firstSeenAt: new Date(r.first_seen_at).toISOString(),
});
const marketOf = (r: QueueRow): NewsMarketText => ({
  title: r.m_title,
  subtitle: r.m_subtitle,
  rulesPrimary: r.rules_primary,
  rulesSecondary: r.rules_secondary,
  closeTime: r.close_time ? new Date(r.close_time).toISOString() : null,
});

export interface NewsStage {
  asked: number;
  checked: number;
  passedOn: number;
  calls: number;
  stopped: AiFailure | null;
  stoppedMessage: string | null;
  errors: number;
  costUsd: number;
  noCall: Record<string, number>;
}

const blank = (): NewsStage => ({ asked: 0, checked: 0, passedOn: 0, calls: 0, stopped: null, stoppedMessage: null, errors: 0, costUsd: 0, noCall: {} });
const HALTING: AiFailure[] = ["no key", "cap reached", "key rejected", "rate limited"];

async function noteFailure(rows: QueueRow[], message: string): Promise<void> {
  await q(
    `UPDATE news_queue SET attempts = attempts + 1, last_error = $4, last_attempt_at = now()
     WHERE (news_id, venue, market_id) IN (SELECT * FROM unnest($1::bigint[], $2::text[], $3::text[]))`,
    [rows.map((r) => r.news_id), rows.map((r) => r.venue), rows.map((r) => r.market_id), message.slice(0, 500)],
  );
}

interface CheckInput {
  row: QueueRow;
  stage: "triage" | "final";
  bearsOn: "direct" | "related" | "unrelated";
  isNew: boolean | null;
  effect: Effect | null;
  reason: string;
  priceThen: PriceThen | null;
  priceAtCheck: number | null;
  ourProbYes: number | null;
  outcome: string;
  callId: number | null;
  aiModel: string;
  promptVersion: string;
}

/** Log the check and take the pair off the queue, together. */
async function logCheck(c: CheckInput): Promise<void> {
  const gap = c.ourProbYes !== null && c.priceThen ? Math.round((c.ourProbYes - c.priceThen.mid) * 1e4) / 1e4 : null;
  await tx(async (db) => {
    await db.query(
      `INSERT INTO news_checks (news_id, venue, market_id, market_version_id, stage, candidate_score, bears_on, is_new, effect, reason,
         price_then_snapshot_id, price_then, price_then_at, price_at_check, our_prob_yes, gap, outcome, call_id, ai_model,
         prompt_version, rules_version)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)`,
      [
        c.row.news_id, c.row.venue, c.row.market_id, c.row.version_id, c.stage, c.row.score, c.bearsOn, c.isNew, c.effect, c.reason,
        c.priceThen?.snapshotId ?? null, c.priceThen?.mid ?? null, c.priceThen?.readAt ?? null, c.priceAtCheck, c.ourProbYes, gap,
        c.outcome, c.callId, c.aiModel, c.promptVersion, rulesVersion(),
      ],
    );
    await db.query("DELETE FROM news_queue WHERE news_id = $1 AND venue = $2 AND market_id = $3", [c.row.news_id, c.row.venue, c.row.market_id]);
  });
}

/** First pass with the cheap model: many headline and market pairs in one request. */
export async function runNewsTriage(hasTime: () => boolean, maxBatches = 5): Promise<NewsStage> {
  const out = blank();
  const settings = await getSettings();
  for (let b = 0; b < maxBatches && hasTime() && !out.stopped; b++) {
    const rows = await q<QueueRow>(
      `${QUEUE_SELECT} WHERE nq.stage = 'triage' AND ${retryable} ORDER BY n.first_seen_at DESC, nq.score DESC LIMIT $1`,
      [NEWS_RULES.triageBatch],
    );
    if (rows.length === 0) break;
    out.asked += 1;
    const res = await aiStructured({
      purpose: "news.triage",
      budget: "news",
      model: settings.ai.triageModel,
      system: NEWS_TRIAGE_SYSTEM,
      user: newsTriageText(rows.map((r) => ({ headline: headlineOf(r), market: marketOf(r) }))),
      schema: NewsTriageSchema,
      maxTokens: NEWS_AI_RULES.triage.maxTokens,
      effort: NEWS_AI_RULES.triage.effort,
      timeoutMs: 30_000,
    });
    out.costUsd += res.costUsd;
    if (!res.ok) {
      if (HALTING.includes(res.kind)) {
        out.stopped = res.kind;
        out.stoppedMessage = res.message;
        break;
      }
      if (res.kind === "refused") {
        // The cheap model declined. Do not lose the pairs: send them to the careful reading.
        await q(
          `UPDATE news_queue SET stage = 'final', triage_note = 'first pass declined; sent to the careful reading'
           WHERE (news_id, venue, market_id) IN (SELECT * FROM unnest($1::bigint[], $2::text[], $3::text[]))`,
          [rows.map((r) => r.news_id), rows.map((r) => r.venue), rows.map((r) => r.market_id)],
        );
        await logFallback("news.desk", `First-pass model declined a batch of ${rows.length} headline and market pair(s); they go straight to the careful reading`);
        out.passedOn += rows.length;
        continue;
      }
      out.errors += 1;
      await noteFailure(rows, res.message);
      continue;
    }
    const byNumber = new Map(res.value.pairs.map((p) => [p.number, p]));
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!;
      const ans = byNumber.get(i + 1);
      if (!ans || ans.bears_on === "direct") {
        // No answer for a pair counts as "not ruled out".
        await q("UPDATE news_queue SET stage = 'final', triage_note = $4 WHERE news_id = $1 AND venue = $2 AND market_id = $3", [
          row.news_id, row.venue, row.market_id, ans?.reason ?? "first pass gave no answer for this pair",
        ]);
        out.passedOn += 1;
        continue;
      }
      await logCheck({
        row, stage: "triage", bearsOn: ans.bears_on, isNew: null, effect: null, reason: ans.reason, priceThen: null, priceAtCheck: null,
        ourProbYes: null, outcome: "ruled out by the first pass", callId: null, aiModel: res.model, promptVersion: NEWS_TRIAGE_PROMPT_VERSION,
      });
      out.checked += 1;
    }
    logLine({
      newsFirstPass: rows.map((r, i) => ({
        headline: clipText(r.n_title, 110), market: clipText(r.m_title, 90), bearsOn: byNumber.get(i + 1)?.bears_on ?? "no answer",
        reason: clipText(byNumber.get(i + 1)?.reason, 140),
      })),
    });
  }
  return out;
}

export interface PriceThen {
  snapshotId: number;
  mid: number;
  readAt: Date;
}

/** The market's last logged two-sided price at or before a moment. */
export async function priceAt(venue: string, marketId: string, at: Date): Promise<PriceThen | null> {
  const rows = await q<{ id: string; read_at: Date; yes_bid: string | null; yes_ask: string | null }>(
    `SELECT id, read_at, yes_bid, yes_ask FROM price_snapshots
     WHERE venue = $1 AND market_id = $2 AND read_at <= $3 ORDER BY read_at DESC LIMIT 5`,
    [venue, marketId, at],
  );
  for (const r of rows) {
    const mid = marketProbYes(num(r.yes_bid), num(r.yes_ask));
    if (mid !== null) return { snapshotId: Number(r.id), mid: Math.round(mid * 1e4) / 1e4, readAt: new Date(r.read_at) };
  }
  return null;
}

const cents = (p: number | null | undefined) => (p === null || p === undefined ? "no price" : `${Math.round(p * 100)} cents`);
const EFFECT_WORDS: Record<Effect, string> = {
  settles_yes: "reports the very thing that settles this market YES",
  settles_no: "reports the very thing that settles this market NO",
  strong_yes: "points strongly toward YES",
  strong_no: "points strongly toward NO",
  lean_yes: "leans toward YES",
  lean_no: "leans toward NO",
  none: "does not change the picture",
};

function reasonsText(headline: QueueRow, effect: Effect, why: string, then: PriceThen, p: number, snap: Snapshot, c: SideChoice): string {
  const mid = snap.yesBid !== null && snap.yesAsk !== null ? (snap.yesBid + snap.yesAsk) / 2 : null;
  return [
    `News: "${headline.n_title}" (${FEED_NAME.get(headline.feed) ?? headline.feed}).`,
    `Read against this market's rules, it ${EFFECT_WORDS[effect]}. ${why}`,
    `Just before the headline came out the market had YES at about ${cents(then.mid)}.`,
    effect.startsWith("settles")
      ? `When a headline reports the settling event itself, this desk puts YES at about ${pct(p)}.`
      : `This desk does not guess a number from a headline: it moves the market's own earlier price by a fixed step, which gives about ${pct(p)} for YES.`,
    `When this call was made the market's price for YES was about ${cents(mid)} (bid ${cents(snap.yesBid)}, ask ${cents(snap.yesAsk)}).`,
    `Buying ${c.side.toUpperCase()} at about ${cents(c.fill.avgPrice)} a contract costs less than that estimate once the fee is counted, ` +
      `leaving about ${((c.edge ?? 0) * 100).toFixed(1)} cents a contract on ${c.fill.contracts} contracts.`,
    "Markets often hear news before a feed publishes it, so the earlier price may already have included it.",
  ].join(" ");
}

const headlineKey = (title: string) => title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/**
 * One row per distinct headline text, keeping the order given (newest first).
 * The same headline carried by two feeds is shown to the model once: twice
 * would read as more evidence than there is.
 */
export function uniqueHeadlines<T extends { n_title: string }>(rows: T[]): T[] {
  const seen = new Set<string>();
  return rows.filter((r) => {
    const k = headlineKey(r.n_title);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** The careful reading with the strong model: one request per market, with all its waiting headlines. */
export async function runNewsFinal(opts: GetOptions, hasTime: () => boolean, maxMarkets = 6, clock: () => Date = () => new Date()): Promise<NewsStage> {
  const out = blank();
  const settings = await getSettings();
  const note = (why: string) => {
    out.noCall[why] = (out.noCall[why] ?? 0) + 1;
  };
  // Markets with waiting headlines, newest news first, skipping any given a careful reading too recently.
  const groups = await q<{ venue: string; market_id: string }>(
    `SELECT nq.venue, nq.market_id FROM news_queue nq JOIN news_items n ON n.id = nq.news_id
     WHERE nq.stage = 'final' AND ${retryable}
       AND NOT EXISTS (
         SELECT 1 FROM news_checks c WHERE c.venue = nq.venue AND c.market_id = nq.market_id AND c.stage = 'final'
           AND c.checked_at > now() - make_interval(mins => ${NEWS_RULES.checkMarketEveryMinutes - RUN_SLACK_MINUTES}))
     GROUP BY nq.venue, nq.market_id ORDER BY max(n.first_seen_at) DESC LIMIT $1`,
    [maxMarkets],
  );
  for (const g of groups) {
    if (!hasTime() || out.stopped) break;
    const rows = await q<QueueRow>(
      `${QUEUE_SELECT} WHERE nq.stage = 'final' AND nq.venue = $1 AND nq.market_id = $2 ORDER BY n.first_seen_at DESC LIMIT $3`,
      [g.venue, g.market_id, NEWS_RULES.headlinesPerCheck],
    );
    if (rows.length === 0) continue;
    const newest = rows[0]!;
    const oldest = rows[rows.length - 1]!;
    // The price just before the news: at the feed's own time for the earliest headline, or when we first saw it if that is earlier.
    const seenAt = new Date(oldest.first_seen_at);
    const outAt = oldest.published_at && new Date(oldest.published_at) < seenAt ? new Date(oldest.published_at) : seenAt;
    const then = await priceAt(g.venue, g.market_id, outAt);
    const common = { stage: "final" as const, bearsOn: "direct" as const, priceAtCheck: null as number | null, callId: null as number | null };
    if (!then) {
      // Without a price from before the news there is nothing to move. Logged, not guessed.
      for (const row of rows) {
        await logCheck({ ...common, row, isNew: null, effect: null, reason: "No two-sided price was logged for this market before the headline came out.", priceThen: null, ourProbYes: null, outcome: "no price from before the news", aiModel: "none", promptVersion: NEWS_FINAL_PROMPT_VERSION });
        out.checked += 1;
      }
      note("no price from before the news");
      continue;
    }
    out.asked += 1;
    const shown = uniqueHeadlines(rows);
    const res = await aiStructured({
      purpose: "news.final",
      budget: "news",
      model: settings.ai.finalModel,
      system: NEWS_FINAL_SYSTEM,
      user: newsFinalText(marketOf(newest), then.mid, shown.map(headlineOf)),
      schema: NewsFinalSchema,
      maxTokens: NEWS_AI_RULES.final.maxTokens,
      effort: NEWS_AI_RULES.final.effort,
      timeoutMs: 70_000,
      useFallbacks: true,
    });
    out.costUsd += res.costUsd;
    if (!res.ok) {
      if (HALTING.includes(res.kind)) {
        out.stopped = res.kind;
        out.stoppedMessage = res.message;
        break;
      }
      out.errors += 1;
      await noteFailure(rows, res.message);
      continue;
    }
    const a = res.value;
    // The gate: news that is not new changes nothing, whatever effect the model named.
    const effect: Effect = a.is_new ? a.effect : "none";
    const driver = shown[Math.min(shown.length, Math.max(1, Math.round(a.driver))) - 1] ?? newest;
    const p = shiftedProb(then.mid, effect);
    const now = clock();
    const ageMin = (now.getTime() - new Date(newest.first_seen_at).getTime()) / 60_000;
    let outcome = "";
    let callId: number | null = null;
    let priceAtCheck: number | null = null;
    if (effect === "none") outcome = a.is_new ? "the news does not change the picture" : "not new information";
    else if (ageMin > NEWS_RULES.maxMinutesToCall) outcome = "read too late to act on";
    else {
      const made = await callCandidates(
        [
          {
            target: { venue: newest.venue, marketId: newest.market_id },
            desk: DESK,
            p,
            call: (snap, choice) => ({
              desk: DESK,
              ourProbYes: Math.round(p * 1e4) / 1e4,
              reasons: reasonsText(driver, effect, a.why, then, p, snap, choice),
              sources: rows.map((r) => ({ title: `${FEED_NAME.get(r.feed) ?? r.feed}: ${r.n_title}`, url: r.n_url, firstSeenAt: new Date(r.first_seen_at).toISOString() })),
              aiModel: res.model,
              promptVersion: NEWS_FINAL_PROMPT_VERSION,
              extra: {
                newsIds: rows.map((r) => Number(r.news_id)), driverNewsId: Number(driver.news_id), effect, priceThen: then.mid,
                priceThenAt: then.readAt.toISOString(), priceThenSnapshotId: then.snapshotId, gap: Math.round((p - then.mid) * 1e4) / 1e4,
                minutesSinceFirstSeen: Math.round(ageMin), minEdge: NEWS_RULES.minEdgePerContract, referenceStake: NEWS_RULES.referenceStake,
              },
            }),
          },
        ],
        {
          minEdge: NEWS_RULES.minEdgePerContract, stake: NEWS_RULES.referenceStake,
          callAgainWhenEstimateMovesBy: NEWS_RULES.callAgainWhenEstimateMovesBy, repeatEveryMinutes: NEWS_RULES.repeatEveryMinutes,
        },
        opts,
        hasTime,
        clock,
      );
      if (made.calls > 0) {
        const [c] = await q<{ id: string; yes_mid: string | null }>(
          "SELECT id, yes_mid FROM calls WHERE desk = $1 AND venue = $2 AND market_id = $3 ORDER BY id DESC LIMIT 1",
          [DESK, newest.venue, newest.market_id],
        );
        callId = c ? Number(c.id) : null;
        priceAtCheck = num(c?.yes_mid);
        outcome = "call made";
        out.calls += 1;
      } else {
        outcome = Object.keys(made.noCall)[0] ?? made.errors[0] ?? "no call";
      }
    }
    if (outcome !== "call made") note(outcome);
    for (const row of rows) {
      await logCheck({
        ...common, row, isNew: a.is_new, effect,
        reason: headlineKey(row.n_title) === headlineKey(driver.n_title) ? a.why : `Read together with the headline this answer rests on. ${a.why}`,
        priceThen: then, priceAtCheck, ourProbYes: Math.round(p * 1e4) / 1e4, outcome, callId, aiModel: res.model, promptVersion: NEWS_FINAL_PROMPT_VERSION,
      });
      out.checked += 1;
    }
    logLine({
      newsCheck: {
        market: clipText(newest.m_title, 110), venue: newest.venue, id: newest.market_id, headlines: shown.map((r) => clipText(r.n_title, 110)),
        isNew: a.is_new, effect, priceThen: then.mid, ours: Math.round(p * 1e4) / 1e4, outcome, why: clipText(a.why, 300), model: res.model,
      },
    });
  }
  return out;
}

export async function newsQueueCounts(): Promise<{ triage: number; final: number; failing: number }> {
  const [r] = await q<{ triage: string; final: string; failing: string }>(
    `SELECT count(*) FILTER (WHERE stage = 'triage')::text AS triage, count(*) FILTER (WHERE stage = 'final')::text AS final,
       count(*) FILTER (WHERE attempts >= 3)::text AS failing FROM news_queue`,
  );
  return { triage: Number(r?.triage ?? 0), final: Number(r?.final ?? 0), failing: Number(r?.failing ?? 0) };
}

// ---- for the pages ----

export interface NewsCheckRow {
  id: number;
  checkedAt: Date;
  feed: string;
  headline: string;
  url: string | null;
  firstSeenAt: Date;
  publishedAt: Date | null;
  venue: string;
  marketId: string;
  marketTitle: string;
  stage: string;
  bearsOn: string;
  effect: string | null;
  reason: string;
  priceThen: number | null;
  ourProbYes: number | null;
  gap: number | null;
  outcome: string;
  callId: number | null;
}

/** The latest readings by the careful pass (and, optionally, first-pass rule-outs), newest first. */
export async function recentNewsChecks(limit = 30, finalOnly = true): Promise<NewsCheckRow[]> {
  const rows = await q<Record<string, unknown>>(
    `SELECT c.id, c.checked_at, n.feed, n.title AS headline, n.url, n.first_seen_at, n.published_at, c.venue, c.market_id,
       v.title AS market_title, c.stage, c.bears_on, c.effect, c.reason, c.price_then, c.our_prob_yes, c.gap, c.outcome, c.call_id
     FROM news_checks c JOIN news_items n ON n.id = c.news_id JOIN market_versions v ON v.id = c.market_version_id
     WHERE ($2::boolean IS FALSE OR c.stage = 'final')
     ORDER BY c.id DESC LIMIT $1`,
    [limit, finalOnly],
  );
  return rows.map((r) => ({
    id: Number(r.id), checkedAt: new Date(r.checked_at as string), feed: FEED_NAME.get(r.feed as string) ?? (r.feed as string),
    headline: r.headline as string, url: (r.url as string) ?? null, firstSeenAt: new Date(r.first_seen_at as string),
    publishedAt: r.published_at ? new Date(r.published_at as string) : null, venue: r.venue as string, marketId: r.market_id as string,
    marketTitle: r.market_title as string, stage: r.stage as string, bearsOn: r.bears_on as string, effect: (r.effect as string) ?? null,
    reason: r.reason as string, priceThen: num(r.price_then), ourProbYes: num(r.our_prob_yes), gap: num(r.gap), outcome: r.outcome as string,
    callId: r.call_id === null || r.call_id === undefined ? null : Number(r.call_id),
  }));
}
