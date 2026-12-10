import { RUN_SLACK_MS } from "@/lib/schedule";
import { aiKeyPresent, groupCapUsd, spentOn } from "@/lib/ai";
import { saveForecast } from "@/lib/forecasts";
import { errorText } from "@/lib/health";
import { OutOfTime } from "@/lib/http";
import { getSettings } from "@/lib/settings";
import { runJob, type HealthReport, type JobContext, type JobResult } from "@/jobs/runner";
import { keepFeeChangesFresh } from "@/desks/gap/scan";
import { newsQueueCounts, readFeeds, runNewsFinal, runNewsTriage } from "@/desks/news/desk";
import { NEWS_RULES } from "@/desks/news/rules";
import { STOCKTWITS_SYMBOLS, fetchSentiment, stocktwitsPage } from "@/sources/stocktwits";
import { BSKY_TERMS, fetchBskyMentions } from "@/sources/apis";
import { lagByFeed, spreadStudy, summarize } from "@/desks/news/spreads";
import { fetchPageviews, looksLikeName, resolveArticle } from "@/sources/wikipedia";
import { logLine } from "@/lib/log";
import { q } from "@/lib/db";

// The news job: read the public feeds and log new headlines; have the AI read
// the fresh ones that could bear on a watched market; make the calls the
// rules allow. It also logs the sentiment readings (no calls come from those
// yet: see SENTIMENT_RULES).

/** AI calls are slow, so this job gets the longer budget; still far below the function limit. */
export const NEWS_BUDGET_MS = 150_000;

/**
 * RULES for online sentiment. It is logged from day one and makes no calls.
 * The crowd on this source leans one way most of the time, so a reading means
 * something only against its own usual level, and that level has to be
 * measured first. A rule for calls is to be proposed from the logged readings,
 * or the desk dropped.
 */
export const SENTIMENT_RULES = {
  source: "Stocktwits public symbol stream; Bluesky post counts",
  readEveryMinutes: 15,
  makesCalls: false,
} as const;

interface State {
  feedsAt?: number;
  sentimentAt?: number;
  feeChangesAt?: number;
  spreadStudyAt?: number;
  pageviewsAt?: number;
}

/** Most subjects looked up a day (two Wikimedia requests each). */
const PAGEVIEW_SUBJECTS = 40;

async function logPageviews(opts: { deadline: number }, hasTime: () => boolean): Promise<{ subjects: number; read: number; errors: string[] }> {
  const rows = await q<{ venue: string; market_id: string; subtitle: string | null; title: string }>(
    `SELECT m.venue, m.market_id, v.subtitle, v.title FROM markets m JOIN market_versions v ON v.id = m.latest_version_id
     WHERE m.watched AND NOT m.resolved AND m.category IN ('politics', 'culture')`,
  );
  const names = new Map<string, string[]>();
  for (const r of rows) {
    const name = looksLikeName(r.subtitle);
    if (name) names.set(name, [...(names.get(name) ?? []), `${r.venue}:${r.market_id}`]);
  }
  const errors: string[] = [];
  let read = 0;
  for (const [name, markets] of [...names.entries()].slice(0, PAGEVIEW_SUBJECTS)) {
    if (!hasTime()) break;
    try {
      const article = await resolveArticle(name, opts);
      if (!article) continue;
      const days = await fetchPageviews(article, 7, opts);
      const last = days[days.length - 1];
      if (!last) continue;
      await saveForecast({
        source: "wikipedia.pageviews",
        subject: `pageviews:${article}`,
        value: last.views,
        unit: "views by people on the last full day",
        detail: { name, day: last.day, last7: days, markets: markets.slice(0, 20) },
        url: `https://en.wikipedia.org/wiki/${encodeURIComponent(article.replace(/ /g, "_"))}`,
        sourceTime: new Date(`${last.day}T23:59:00Z`),
      });
      read += 1;
    } catch (e) {
      if (e instanceof OutOfTime) throw e;
      errors.push(`${name}: ${errorText(e)}`);
    }
  }
  return { subjects: Math.min(names.size, PAGEVIEW_SUBJECTS), read, errors };
}

async function logSentiment(opts: { deadline: number }): Promise<{ read: number; errors: string[] }> {
  const errors: string[] = [];
  let read = 0;
  for (const symbol of STOCKTWITS_SYMBOLS) {
    try {
      const r = await fetchSentiment(symbol, opts);
      await saveForecast({
        source: "stocktwits.stream",
        subject: `sentiment:${symbol}`,
        value: r.bullishShare,
        unit: "bullish share of tagged messages",
        detail: { messages: r.messages, bullish: r.bullish, bearish: r.bearish, untagged: r.untagged, newestAt: r.newestAt?.toISOString() ?? null, oldestAt: r.oldestAt?.toISOString() ?? null, newestId: r.newestId },
        url: stocktwitsPage(symbol),
        sourceTime: r.newestAt,
      });
      read += 1;
    } catch (e) {
      if (e instanceof OutOfTime) throw e;
      errors.push(`${symbol}: ${errorText(e)}`);
    }
  }
  // Bluesky: how often each term is posted (counts only, no post text kept).
  for (const term of BSKY_TERMS) {
    try {
      const m = await fetchBskyMentions(term, opts);
      await saveForecast({
        source: "bluesky.search",
        subject: `mentions:${term}`,
        value: m.perHour,
        unit: "posts an hour (newest 100)",
        detail: { posts: m.posts, newestAt: m.newestAt?.toISOString() ?? null, oldestAt: m.oldestAt?.toISOString() ?? null },
        url: `https://bsky.app/search?q=${encodeURIComponent(term)}`,
        sourceTime: m.newestAt,
      });
      read += 1;
    } catch (e) {
      if (e instanceof OutOfTime) throw e;
      errors.push(`Bluesky ${term}: ${errorText(e)}`);
    }
  }
  return { read, errors };
}

export async function newsJob(ctx: JobContext): Promise<JobResult> {
  const state = ctx.state as State;
  const opts = { deadline: ctx.deadline - 3000, onRetry: ctx.onRetry };
  const health: HealthReport[] = [];
  const notes: string[] = [];
  const now = Date.now();

  // 1. Headlines.
  if (!state.feedsAt || now - state.feedsAt >= NEWS_RULES.readEveryMinutes * 60_000 - RUN_SLACK_MS) {
    const r = await readFeeds(opts, () => ctx.hasTime(110_000));
    state.feedsAt = now;
    await ctx.saveState(state as Record<string, unknown>);
    const detail = { feeds: r.feeds, read: r.read, headlinesSeen: r.itemsSeen, newHeadlines: r.itemsNew, fresh: r.fresh, queuedForReading: r.queued, errors: r.errors.length, sampleErrors: r.errors.slice(0, 3) };
    // Failing only when no feed could be read; one feed down is listed.
    health.push(r.read === 0 ? { source: "news.feeds", ok: false, error: r.errors.slice(0, 3).join(" | ") || "no feed could be read", detail } : { source: "news.feeds", ok: true, detail });
    notes.push(`${r.read} of ${r.feeds} feed(s) read, ${r.itemsNew} new headline(s), ${r.fresh} fresh, ${r.queued} queued against a market`);
  }

  // 2. Sentiment readings (logged only).
  if (!state.sentimentAt || now - state.sentimentAt >= SENTIMENT_RULES.readEveryMinutes * 60_000 - RUN_SLACK_MS) {
    const s = await logSentiment(opts);
    state.sentimentAt = now;
    await ctx.saveState(state as Record<string, unknown>);
    const detail = { symbols: STOCKTWITS_SYMBOLS.length + BSKY_TERMS.length, read: s.read, makesCalls: SENTIMENT_RULES.makesCalls, errors: s.errors.length, sampleErrors: s.errors.slice(0, 3) };
    health.push(s.read === 0 ? { source: "sentiment.log", ok: false, error: s.errors.slice(0, 3).join(" | ") || "no reading", detail } : { source: "sentiment.log", ok: true, detail });
  }

  // 2a. Once a day: Wikipedia pageviews for the people named in watched politics and culture markets (logged only).
  if (!state.pageviewsAt || now - state.pageviewsAt >= 24 * 3600_000) {
    state.pageviewsAt = now;
    await ctx.saveState(state as Record<string, unknown>);
    const pv = await logPageviews(opts, () => ctx.hasTime(90_000));
    health.push(
      pv.read === 0 && pv.errors.length > 0
        ? { source: "attention.wikipedia", ok: false, error: pv.errors.slice(0, 3).join(" | "), detail: pv }
        : { source: "attention.wikipedia", ok: true, detail: pv },
    );
  }

  // 2b. Once an hour: do prices widen around news? (a study from logged prices; no calls)
  if (!state.spreadStudyAt || now - state.spreadStudyAt >= 60 * 60_000 - 20_000) {
    state.spreadStudyAt = now;
    await ctx.saveState(state as Record<string, unknown>);
    try {
      const ev = await spreadStudy();
      logLine({ newsSpreads: summarize(ev), newsLagByFeed: lagByFeed(ev) });
    } catch (e) {
      notes.push(`spread study failed: ${errorText(e)}`);
    }
  }

  // 3. The AI readings, cheapest first, then any calls.
  let stopped: string | null = null;
  let stoppedKind: string | null = null;
  let cost = 0;
  let errors = 0;
  let calls = 0;
  const noCall: Record<string, number> = {};
  if (aiKeyPresent()) {
    const triage = await runNewsTriage(() => ctx.hasTime(100_000));
    cost += triage.costUsd;
    errors += triage.errors;
    if (triage.asked) notes.push(`first pass: ${triage.asked} batch(es), ${triage.passedOn} pair(s) passed on, ${triage.checked} ruled out`);
    stopped = triage.stoppedMessage;
    stoppedKind = triage.stopped;
    if (!triage.stopped) {
      await keepFeeChangesFresh(state, opts);
      const fin = await runNewsFinal(opts, () => ctx.hasTime(80_000));
      cost += fin.costUsd;
      errors += fin.errors;
      calls = fin.calls;
      Object.assign(noCall, fin.noCall);
      if (fin.asked) notes.push(`careful reading: ${fin.asked} market(s) read, ${fin.checked} headline(s) logged, ${fin.calls} call(s) written`);
      stopped = fin.stoppedMessage;
      stoppedKind = fin.stopped;
    }
  } else {
    stopped = "waiting for the Anthropic key: ANTHROPIC_API_KEY is not set in Vercel";
    stoppedKind = "no key";
  }
  await ctx.saveState(state as Record<string, unknown>);

  const queue = await newsQueueCounts();
  const settings = await getSettings();
  const spent = await spentOn(undefined, "news.");
  const detail = {
    waitingFirstPass: queue.triage,
    waitingCarefulReading: queue.final,
    callsThisRun: calls,
    noCallBecause: noCall,
    spentTodayUsd: Math.round(spent * 100) / 100,
    shareOfCapUsd: Math.round(groupCapUsd("news", settings.ai) * 100) / 100,
    costThisRunUsd: Math.round(cost * 10000) / 10000,
    errorsThisRun: errors,
    repeatedlyFailing: queue.failing,
  };
  // Reaching the spend share is the designed wait, not a failure. A missing or rejected key is.
  const down = stoppedKind === "no key" || stoppedKind === "key rejected" || stoppedKind === "rate limited";
  health.push(
    down
      ? { source: "news.desk", ok: false, error: stopped ?? "stopped", detail }
      : { source: "news.desk", ok: true, detail: { ...detail, waiting: stoppedKind === "cap reached" ? stopped : undefined } },
  );
  if (stopped) notes.push(stopped);
  const waiting = queue.triage + queue.final;
  return {
    outcome: waiting > 0 && stoppedKind !== null ? "partial" : "done",
    processed: calls,
    note: [...notes, waiting ? `${waiting} headline and market pair(s) waiting` : ""].filter(Boolean).join("; "),
    health,
  };
}

export const runNews = () => runJob("news.desk", ["news.feeds", "news.desk"], newsJob, NEWS_BUDGET_MS);
