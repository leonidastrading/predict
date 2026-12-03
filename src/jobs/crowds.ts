import { q } from "@/lib/db";
import { saveForecast } from "@/lib/forecasts";
import { getJson } from "@/lib/http";
import { logLine } from "@/lib/log";
import { num } from "@/lib/num";
import { runJob, type JobContext, type JobResult } from "@/jobs/runner";
import { findCandidates, tokenize } from "@/desks/gap/candidates";

// Other forecasters as a consensus check, logged only. PredictIt's public
// market data (one request, every contract) and Manifold's search (one
// request per market looked up) are matched to watched markets by text, the
// same way cross-venue candidates are found, and logged beside the market's
// own price. A text match is not a checked match: the matched question is
// logged with its score so it can be judged. Disagreements of 15 points or
// more are flagged in the log.

export const CROWD_RULES = { everyHours: 6, manifoldLookups: 60, minScore: 0.6, flagAt: 0.15 } as const;

interface Ours {
  venue: string;
  market_id: string;
  title: string;
  subtitle: string | null;
  close_time: string | Date | null;
  yes_bid: string | null;
  yes_ask: string | null;
}

export interface CrowdQuestion {
  id: string;
  text: string;
  p: number;
  url: string;
}

export function parsePredictIt(j: { markets?: { name?: string; url?: string; contracts?: { id?: number; name?: string; lastTradePrice?: number | null; status?: string }[] }[] }): CrowdQuestion[] {
  const out: CrowdQuestion[] = [];
  for (const m of j.markets ?? []) {
    const multi = (m.contracts ?? []).length > 1;
    for (const c of m.contracts ?? []) {
      if (c.status !== "Open" || typeof c.lastTradePrice !== "number") continue;
      out.push({ id: `predictit:${c.id}`, text: multi ? `${m.name} ${c.name}` : (m.name ?? ""), p: c.lastTradePrice, url: m.url ?? "https://www.predictit.org/" });
    }
  }
  return out;
}

export function parseManifold(j: { id?: string; question?: string; probability?: number; url?: string; isResolved?: boolean; outcomeType?: string }[]): CrowdQuestion[] {
  return (j ?? [])
    .filter((m) => m.outcomeType === "BINARY" && !m.isResolved && typeof m.probability === "number" && m.question)
    .map((m) => ({ id: `manifold:${m.id}`, text: m.question!, p: m.probability!, url: m.url ?? "https://manifold.markets/" }));
}

/** Best text match of each of our markets among the crowd's questions, at or above the score. */
export function matchCrowd(ours: { key: string; text: string }[], crowd: CrowdQuestion[], minScore: number): Map<string, { q: CrowdQuestion; score: number }> {
  const epoch = new Date(0);
  const c = findCandidates(
    crowd.map((x) => ({ id: x.id, text: x.text, closeTime: epoch })),
    ours.map((o) => ({ id: o.key, text: o.text, closeTime: epoch })),
  );
  const byId = new Map(crowd.map((x) => [x.id, x]));
  const out = new Map<string, { q: CrowdQuestion; score: number }>();
  for (const k of c) {
    if (k.score < minScore) continue;
    const have = out.get(k.kalshiId);
    if (!have || have.score < k.score) out.set(k.kalshiId, { q: byId.get(k.polyusId)!, score: k.score });
  }
  return out;
}

/** Watched open markets as text to match, with each one's current mid when two-sided. */
export async function loadWatchedForCrowds(): Promise<{ docs: { key: string; text: string; closeTime: Date | null }[]; mids: Map<string, number | null> }> {
  const ours = await q<Ours>(
    `SELECT m.venue, m.market_id, v.title, v.subtitle, v.close_time, s.yes_bid, s.yes_ask
     FROM markets m JOIN market_versions v ON v.id = m.latest_version_id
     LEFT JOIN LATERAL (SELECT yes_bid, yes_ask FROM price_snapshots s WHERE s.venue = m.venue AND s.market_id = m.market_id ORDER BY read_at DESC LIMIT 1) s ON true
     WHERE m.watched AND NOT m.resolved ORDER BY m.last_volume_24h DESC NULLS LAST`,
  );
  const docs = ours.map((o) => ({ key: `${o.venue}:${o.market_id}`, text: `${o.title} ${o.subtitle ?? ""}`, closeTime: o.close_time ? new Date(o.close_time) : null }));
  const mids = new Map<string, number | null>(ours.map((o) => {
    const b = num(o.yes_bid);
    const a = num(o.yes_ask);
    return [`${o.venue}:${o.market_id}`, b !== null && a !== null && b > 0 && a < 1 ? (b + a) / 2 : null];
  }));
  return { docs, mids };
}

export async function crowdsJob(ctx: JobContext): Promise<JobResult> {
  const last = typeof ctx.state.lastRunAt === "number" ? ctx.state.lastRunAt : 0;
  if (Date.now() - last < CROWD_RULES.everyHours * 3600_000) return { outcome: "skipped", processed: 0, note: "read in the last 6 hours" };
  await ctx.saveState({ lastRunAt: Date.now() });
  const opts = { deadline: ctx.deadline - 3000, onRetry: ctx.onRetry, retries: 1 };
  const { docs, mids } = await loadWatchedForCrowds();
  const errors: string[] = [];
  const crowd: Record<string, CrowdQuestion[]> = { predictit: [], manifold: [] };
  try {
    crowd.predictit = parsePredictIt(await getJson("https://www.predictit.org/api/marketdata/all/", opts));
  } catch (e) {
    errors.push(`PredictIt: ${e instanceof Error ? e.message : String(e)}`);
  }
  for (const d of docs.slice(0, CROWD_RULES.manifoldLookups)) {
    if (!ctx.hasTime(8000)) break;
    const term = tokenize(d.text).slice(0, 6).join(" ");
    if (!term) continue;
    try {
      crowd.manifold!.push(...parseManifold(await getJson(`https://api.manifold.markets/v0/search-markets?term=${encodeURIComponent(term)}&limit=5`, opts)));
    } catch (e) {
      errors.push(`Manifold: ${e instanceof Error ? e.message : String(e)}`);
      break;
    }
  }
  let logged = 0;
  const flags: { market: string; crowd: string; crowdP: number; mid: number }[] = [];
  for (const [name, qs] of Object.entries(crowd)) {
    const unique = [...new Map(qs.map((x) => [x.id, x])).values()];
    for (const [key, m] of matchCrowd(docs, unique, CROWD_RULES.minScore)) {
      const mid = mids.get(key) ?? null;
      await saveForecast({
        source: `crowd.${name}`,
        subject: key,
        value: Math.round(m.q.p * 1e4) / 1e4,
        unit: "the other forecaster's chance of YES (text match, not checked)",
        detail: { question: m.q.text, questionId: m.q.id, matchScore: Math.round(m.score * 1000) / 1000, marketMid: mid },
        url: m.q.url,
        sourceTime: null,
      });
      logged += 1;
      if (mid !== null && Math.abs(m.q.p - mid) >= CROWD_RULES.flagAt) flags.push({ market: key, crowd: m.q.text.slice(0, 80), crowdP: m.q.p, mid });
    }
  }
  logLine({ crowds: { logged, disagreements: flags.slice(0, 10) } });
  const detail = { predictitQuestions: crowd.predictit!.length, manifoldQuestions: crowd.manifold!.length, logged, disagreements: flags.length, errors: errors.length, sampleErrors: errors.slice(0, 3) };
  return {
    outcome: "done",
    processed: logged,
    note: `${logged} market(s) matched to another forecaster, ${flags.length} disagreeing by 15 points or more`,
    health: [{ source: "crowds.consensus", ok: errors.length < 2, error: errors.length ? errors.join(" | ") : undefined, detail }],
  };
}

export const runCrowds = () => runJob("crowds.consensus", ["crowds.consensus"], crowdsJob, 50_000);
