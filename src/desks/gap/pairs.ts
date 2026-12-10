import { RUN_SLACK_MINUTES } from "@/lib/schedule";
import { q, tx } from "@/lib/db";
import { aiStructured, type AiFailure } from "@/lib/ai";
import { logFallback, logInfo } from "@/lib/health";
import { clipText, logLine } from "@/lib/log";
import { num } from "@/lib/num";
import { getSettings } from "@/lib/settings";
import { rulesVersion } from "@/rules/version";
import { CANDIDATE_RULES, findCandidates, type MatchDoc } from "@/desks/gap/candidates";
import { canInherit, labelsAgree, type FamilyMarket } from "@/desks/gap/family";
import { PAIR_RULES, quotedRoom } from "@/desks/gap/rules";
import {
  AI_CALL_RULES,
  FINAL_PROMPT_VERSION,
  FINAL_SYSTEM,
  FinalSchema,
  TRIAGE_PROMPT_VERSION,
  TRIAGE_SYSTEM,
  TriageSchema,
  finalUserText,
  differencesText,
  gateFinal,
  triageUserText,
  type MarketText,
} from "@/desks/gap/prompts";

// Cross-venue pairs: candidates -> cheap first pass -> careful final check ->
// an append-only decision with the reason for each of the three tests.
// Anything waiting (for the key, the spend cap, or its turn) stays in
// pair_queue until it is decided. Nothing is dropped.

export { PAIR_RULES };

/**
 * What a match depends on. When this hash changes for either market, an old
 * decision no longer stands and the pair is checked again.
 */
export const TEXT_HASH_SQL = (v: string) => `md5(concat_ws('|',
  coalesce(${v}.title,'-'), coalesce(${v}.subtitle,'-'), coalesce(${v}.rules_primary,'-'),
  coalesce(${v}.rules_secondary,'-'), coalesce(${v}.settlement_sources::text,'-'),
  coalesce(${v}.close_time::text,'-'), coalesce(${v}.expected_resolve_time::text,'-'),
  coalesce(${v}.latest_resolve_time::text,'-')))`;

const OPEN_STATUS = `('active','open','MARKET_STATUS_OPEN')`;

interface DocRow {
  venue: "kalshi" | "polyus";
  market_id: string;
  title: string;
  subtitle: string | null;
  close_time: Date | null;
  text_hash: string;
}

export interface CandidateRefresh {
  kalshi: number;
  polyus: number;
  candidates: number;
  queued: number;
  alreadyDecided: number;
  removedStale: number;
}

/** Re-run the text search and queue any pair that has no decision for its current text. */
export async function refreshCandidates(): Promise<CandidateRefresh> {
  const rows = await q<DocRow>(
    `SELECT m.venue, m.market_id, v.title, v.subtitle, v.close_time, ${TEXT_HASH_SQL("v")} AS text_hash
     FROM markets m JOIN market_versions v ON v.id = m.latest_version_id
     WHERE NOT m.resolved AND m.tradable_in_mi
       AND (m.status IS NULL OR m.status IN ${OPEN_STATUS})
       AND (m.close_time IS NULL OR m.close_time > now() + make_interval(hours => $1::int))`,
    [PAIR_RULES.minHoursToClose],
  );
  const doc = (r: DocRow): MatchDoc => ({
    id: r.market_id,
    text: `${r.title} ${r.subtitle ?? ""}`,
    closeTime: r.close_time ? new Date(r.close_time) : null,
  });
  const k = rows.filter((r) => r.venue === "kalshi");
  const p = rows.filter((r) => r.venue === "polyus");
  const hash = new Map(rows.map((r) => [`${r.venue}|${r.market_id}`, r.text_hash]));
  const cands = findCandidates(p.map(doc), k.map(doc), CANDIDATE_RULES);

  // Queue rows whose market has closed or whose text has changed are out of date.
  const stale = await q<{ kalshi_market_id: string; polyus_market_id: string; kalshi_text_hash: string; polyus_text_hash: string }>(
    "SELECT kalshi_market_id, polyus_market_id, kalshi_text_hash, polyus_text_hash FROM pair_queue",
  );
  const queued = new Map(stale.map((s) => [`${s.kalshi_market_id}|${s.polyus_market_id}`, s]));
  const toRemove = stale.filter(
    (s) => hash.get(`kalshi|${s.kalshi_market_id}`) !== s.kalshi_text_hash || hash.get(`polyus|${s.polyus_market_id}`) !== s.polyus_text_hash,
  );
  if (toRemove.length) {
    await q(
      `DELETE FROM pair_queue WHERE (kalshi_market_id, polyus_market_id) IN (SELECT * FROM unnest($1::text[], $2::text[]))`,
      [toRemove.map((s) => s.kalshi_market_id), toRemove.map((s) => s.polyus_market_id)],
    );
    for (const s of toRemove) queued.delete(`${s.kalshi_market_id}|${s.polyus_market_id}`);
    await logInfo(
      "gap.matching",
      `${toRemove.length} waiting pair(s) left the queue because a market closed or its text changed; changed ones are queued again for a fresh check`,
    );
  }

  // Pairs already decided for exactly this text are not asked again.
  const decided = await q<{
    kalshi_market_id: string; polyus_market_id: string; kalshi_text_hash: string; polyus_text_hash: string;
    stage: string; verdict: string; prompt_version: string;
  }>(
    `SELECT DISTINCT ON (kalshi_market_id, polyus_market_id) kalshi_market_id, polyus_market_id, kalshi_text_hash,
       polyus_text_hash, stage, verdict, prompt_version
     FROM pair_decisions ORDER BY kalshi_market_id, polyus_market_id, id DESC`,
  );
  const decidedFor = new Map(decided.map((d) => [`${d.kalshi_market_id}|${d.polyus_market_id}`, d]));

  let alreadyDecided = 0;
  let recheck = 0;
  const add: { k: string; p: string; kh: string; ph: string; score: number; shared: string[]; stage: "triage" | "final"; note: string | null }[] = [];
  for (const c of cands) {
    const key = `${c.kalshiId}|${c.polyusId}`;
    const kh = hash.get(`kalshi|${c.kalshiId}`)!;
    const ph = hash.get(`polyus|${c.polyusId}`)!;
    const d = decidedFor.get(key);
    let stage: "triage" | "final" = "triage";
    let note: string | null = null;
    if (d && d.kalshi_text_hash === kh && d.polyus_text_hash === ph) {
      // A match stands only under the careful-check prompt in force now.
      const outdatedMatch = d.stage === "final" && d.verdict === "match" && d.prompt_version !== FINAL_PROMPT_VERSION;
      if (!outdatedMatch) {
        alreadyDecided += 1;
        continue;
      }
      stage = "final";
      note = "confirmed under an earlier version of the careful check; checking again";
    }
    if (queued.has(key)) continue;
    if (stage === "final") recheck += 1;
    add.push({ k: c.kalshiId, p: c.polyusId, kh, ph, score: c.score, shared: c.shared, stage, note });
  }
  for (let i = 0; i < add.length; i += 500) {
    const batch = add.slice(i, i + 500);
    await q(
      `INSERT INTO pair_queue (kalshi_market_id, polyus_market_id, kalshi_text_hash, polyus_text_hash, stage, score, shared_terms, triage_note)
       SELECT x.k, x.p, x.kh, x.ph, x.stage, x.score, x.shared, x.note
       FROM jsonb_to_recordset($1::jsonb) AS x(k text, p text, kh text, ph text, score numeric, shared jsonb, stage text, note text)
       ON CONFLICT (kalshi_market_id, polyus_market_id) DO NOTHING`,
      [JSON.stringify(batch)],
    );
  }
  if (recheck) {
    await logInfo("gap.matching", `${recheck} confirmed pair(s) were checked under an earlier version of the careful check; they are queued for a fresh check and not acted on meanwhile`);
  }
  return { kalshi: k.length, polyus: p.length, candidates: cands.length, queued: add.length, alreadyDecided, removedStale: toRemove.length };
}

interface TextRow {
  venue: "kalshi" | "polyus";
  market_id: string;
  version_id: string;
  title: string;
  subtitle: string | null;
  rules_primary: string | null;
  rules_secondary: string | null;
  settlement_sources: { name: string; url: string | null }[] | null;
  open_time: Date | null;
  close_time: Date | null;
  expected_resolve_time: Date | null;
  latest_resolve_time: Date | null;
  text_hash: string;
}

type LoadedText = MarketText & { versionId: number; textHash: string };

async function loadTexts(venue: "kalshi" | "polyus", ids: string[]): Promise<Map<string, LoadedText>> {
  if (ids.length === 0) return new Map();
  const rows = await q<TextRow>(
    `SELECT m.venue, m.market_id, v.id AS version_id, v.title, v.subtitle, v.rules_primary, v.rules_secondary,
       v.settlement_sources, v.open_time, v.close_time, v.expected_resolve_time, v.latest_resolve_time,
       ${TEXT_HASH_SQL("v")} AS text_hash
     FROM markets m JOIN market_versions v ON v.id = m.latest_version_id
     WHERE m.venue = $1 AND m.market_id = ANY($2::text[])`,
    [venue, ids],
  );
  const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);
  return new Map(
    rows.map((r) => [
      r.market_id,
      {
        venue: r.venue,
        marketId: r.market_id,
        title: r.title,
        subtitle: r.subtitle,
        rulesPrimary: r.rules_primary,
        rulesSecondary: r.rules_secondary,
        settlementSources: r.settlement_sources,
        openTime: iso(r.open_time),
        closeTime: iso(r.close_time),
        expectedResolveTime: iso(r.expected_resolve_time),
        latestResolveTime: iso(r.latest_resolve_time),
        versionId: Number(r.version_id),
        textHash: r.text_hash,
      },
    ]),
  );
}

interface QueueRow {
  kalshi_market_id: string;
  polyus_market_id: string;
  kalshi_text_hash: string;
  polyus_text_hash: string;
  score: string;
  shared_terms: string[] | null;
  triage_note: string | null;
}

export interface StageOutcome {
  asked: number;
  decided: number;
  matches: number;
  nearMisses: number;
  passedOn: number;
  /** Decided without asking the AI, from an AI-checked sibling pair with the same wording. */
  reused: number;
  /** Set when the stage had to stop: no key, cap reached, key rejected... */
  stopped: AiFailure | null;
  stoppedMessage: string | null;
  errors: number;
  costUsd: number;
}

const blankOutcome = (): StageOutcome => ({
  asked: 0, decided: 0, matches: 0, nearMisses: 0, passedOn: 0, reused: 0, stopped: null, stoppedMessage: null, errors: 0, costUsd: 0,
});

/** Failures that mean "stop asking for now", as opposed to one bad answer. */
const HALTING: AiFailure[] = ["no key", "cap reached", "key rejected", "rate limited"];

async function noteFailure(rows: QueueRow[], message: string): Promise<void> {
  await q(
    `UPDATE pair_queue SET attempts = attempts + 1, last_error = $3, last_attempt_at = now()
     WHERE (kalshi_market_id, polyus_market_id) IN (SELECT * FROM unnest($1::text[], $2::text[]))`,
    [rows.map((r) => r.kalshi_market_id), rows.map((r) => r.polyus_market_id), message.slice(0, 500)],
  );
}

async function dropStale(rows: QueueRow[]): Promise<void> {
  if (rows.length === 0) return;
  await q(
    `DELETE FROM pair_queue WHERE (kalshi_market_id, polyus_market_id) IN (SELECT * FROM unnest($1::text[], $2::text[]))`,
    [rows.map((r) => r.kalshi_market_id), rows.map((r) => r.polyus_market_id)],
  );
}

interface DecisionInput {
  row: QueueRow;
  kalshi: LoadedText;
  polyus: LoadedText;
  stage: "triage" | "final";
  verdict: "match" | "near_miss" | "different";
  polarity: "same" | "inverted" | null;
  sameOutcome: boolean | null;
  sameOutcomeWhy: string | null;
  sameRules: boolean | null;
  sameRulesWhy: string | null;
  sameDeadline: boolean | null;
  sameDeadlineWhy: string | null;
  residualRisk: string | null;
  summary: string;
  aiModel: string;
  promptVersion: string;
  /** Set when the decision is taken from an AI-checked sibling pair. */
  inheritedFrom?: number;
}

/** Log the decision and take the pair off the queue, together. */
async function decide(d: DecisionInput): Promise<number> {
  return tx(async (c) => {
    const ins = await c.query<{ id: string }>(
      `INSERT INTO pair_decisions (kalshi_market_id, polyus_market_id, kalshi_version_id, polyus_version_id,
         kalshi_text_hash, polyus_text_hash, stage, verdict, polarity, same_outcome, same_outcome_why, same_rules,
         same_rules_why, same_deadline, same_deadline_why, residual_risk, summary, candidate_score, shared_terms,
         ai_model, prompt_version, rules_version, inherited_from)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23) RETURNING id`,
      [
        d.row.kalshi_market_id, d.row.polyus_market_id, d.kalshi.versionId, d.polyus.versionId, d.kalshi.textHash,
        d.polyus.textHash, d.stage, d.verdict, d.polarity, d.sameOutcome, d.sameOutcomeWhy, d.sameRules, d.sameRulesWhy,
        d.sameDeadline, d.sameDeadlineWhy, d.residualRisk, d.summary, d.row.score, JSON.stringify(d.row.shared_terms ?? []),
        d.aiModel, d.promptVersion, rulesVersion(), d.inheritedFrom ?? null,
      ],
    );
    await c.query("DELETE FROM pair_queue WHERE kalshi_market_id = $1 AND polyus_market_id = $2", [
      d.row.kalshi_market_id,
      d.row.polyus_market_id,
    ]);
    if (d.verdict === "match") {
      // Watch both sides of a confirmed pair so their order books are logged.
      await c.query(
        `UPDATE markets SET watched = true, watch_reason = 'pair'
         WHERE (venue = 'kalshi' AND market_id = $1) OR (venue = 'polyus' AND market_id = $2)`,
        [d.row.kalshi_market_id, d.row.polyus_market_id],
      );
    }
    return Number(ins.rows[0]!.id);
  });
}

// ---- sibling pairs: one careful check per pair of events (see family.ts) ----

interface FamilyDbRow {
  market_id: string;
  family: string | null;
  label: string | null;
  title: string;
  subtitle: string | null;
  rules_primary: string | null;
  rules_secondary: string | null;
  open_time: Date | null;
  fixed: string;
}

async function loadFamily(venue: "kalshi" | "polyus", ids: string[]): Promise<Map<string, FamilyMarket>> {
  if (ids.length === 0) return new Map();
  // Kalshi groups markets by event and names the outcome in the sub-title;
  // Polymarket US groups them by question and names the outcome in the title.
  const family = venue === "kalshi" ? "v.event_id" : "v.raw->>'question'";
  const label = venue === "kalshi" ? "v.subtitle" : "v.raw->>'title'";
  const rows = await q<FamilyDbRow>(
    `SELECT m.market_id, ${family} AS family, ${label} AS label, v.title, v.subtitle, v.rules_primary, v.rules_secondary,
       v.open_time,
       concat_ws('|', coalesce(v.close_time::text,'-'), coalesce(v.expected_resolve_time::text,'-'),
         coalesce(v.latest_resolve_time::text,'-'), coalesce(v.settlement_sources::text,'-')) AS fixed
     FROM markets m JOIN market_versions v ON v.id = m.latest_version_id
     WHERE m.venue = $1 AND m.market_id = ANY($2::text[])`,
    [venue, ids],
  );
  return new Map(
    rows.map((r) => [
      r.market_id,
      {
        marketId: r.market_id,
        family: r.family,
        label: r.label,
        texts: [r.title, r.subtitle ?? "", r.rules_primary ?? "", r.rules_secondary ?? ""],
        openTime: r.open_time ? new Date(r.open_time).toISOString() : null,
        fixed: r.fixed,
      },
    ]),
  );
}

interface ParentRow {
  id: string;
  kalshi_market_id: string;
  polyus_market_id: string;
  verdict: "match" | "near_miss" | "different";
  polarity: "same" | "inverted" | null;
  same_outcome: boolean | null;
  same_outcome_why: string | null;
  same_rules: boolean | null;
  same_rules_why: string | null;
  same_deadline: boolean | null;
  same_deadline_why: string | null;
  residual_risk: string | null;
  summary: string;
  ai_model: string;
  prompt_version: string;
}

const FAMILY_JOIN = `
  JOIN markets km ON km.venue = 'kalshi' AND km.market_id = d.kalshi_market_id
  JOIN market_versions kv ON kv.id = km.latest_version_id
  JOIN markets pm ON pm.venue = 'polyus' AND pm.market_id = d.polyus_market_id
  JOIN market_versions pv ON pv.id = pm.latest_version_id`;
const LATEST_FOR_PAIR = `NOT EXISTS (SELECT 1 FROM pair_decisions n
  WHERE n.kalshi_market_id = d.kalshi_market_id AND n.polyus_market_id = d.polyus_market_id AND n.id > d.id)`;

/** Careful checks the AI itself made, under the prompt in force, for pairs joining these two events. */
async function findParents(kalshiFamily: string, polyusFamily: string): Promise<ParentRow[]> {
  return q<ParentRow>(
    `SELECT d.* FROM pair_decisions d ${FAMILY_JOIN}
     WHERE d.stage = 'final' AND d.inherited_from IS NULL AND d.prompt_version = $3
       AND kv.event_id = $1 AND pv.raw->>'question' = $2
       AND ${TEXT_HASH_SQL("kv")} = d.kalshi_text_hash AND ${TEXT_HASH_SQL("pv")} = d.polyus_text_hash
       AND ${LATEST_FOR_PAIR}
     ORDER BY d.id DESC LIMIT 25`,
    [kalshiFamily, polyusFamily, FINAL_PROMPT_VERSION],
  );
}

const inheritedSummary = (parent: ParentRow, parentLabel: string | null, childLabel: string | null) =>
  `These two markets read word for word like the pair in match check number ${parent.id}, with "${childLabel ?? ""}" in place of "${parentLabel ?? ""}", ` +
  `so that check's answer is used here without asking again. It found: ${parent.summary}`;

/**
 * Decide a pair from an AI-checked sibling, if the wording tests in family.ts
 * all pass. Returns null when it cannot, and the pair then goes to the AI.
 */
async function tryInherit(
  row: QueueRow,
  kalshi: LoadedText,
  polyus: LoadedText,
  only?: ParentRow,
): Promise<{ decisionId: number; parentId: number; verdict: ParentRow["verdict"] } | null> {
  const kf = (await loadFamily("kalshi", [row.kalshi_market_id])).get(row.kalshi_market_id);
  const pf = (await loadFamily("polyus", [row.polyus_market_id])).get(row.polyus_market_id);
  if (!kf?.family || !pf?.family || !labelsAgree(kf, pf)) return null;
  const parents = only ? [only] : await findParents(kf.family, pf.family);
  if (parents.length === 0) return null;
  const pks = await loadFamily("kalshi", parents.map((x) => x.kalshi_market_id));
  const pps = await loadFamily("polyus", parents.map((x) => x.polyus_market_id));
  for (const parent of parents) {
    const pk = pks.get(parent.kalshi_market_id);
    const pp = pps.get(parent.polyus_market_id);
    if (!pk || !pp || !canInherit({ kalshi: pk, polyus: pp }, { kalshi: kf, polyus: pf })) continue;
    const decisionId = await decide({
      row, kalshi, polyus, stage: "final", verdict: parent.verdict, polarity: parent.polarity,
      sameOutcome: parent.same_outcome, sameOutcomeWhy: parent.same_outcome_why, sameRules: parent.same_rules,
      sameRulesWhy: parent.same_rules_why, sameDeadline: parent.same_deadline, sameDeadlineWhy: parent.same_deadline_why,
      residualRisk: parent.residual_risk, summary: inheritedSummary(parent, pk.label, kf.label),
      aiModel: parent.ai_model, promptVersion: parent.prompt_version, inheritedFrom: Number(parent.id),
    });
    return { decisionId, parentId: Number(parent.id), verdict: parent.verdict };
  }
  return null;
}

/**
 * Right after the AI decides a pair, give the same answer to its siblings
 * that are still waiting. After a match, siblings the cheap first pass had
 * ruled out are also brought into line, so one event never gets two answers.
 */
async function sweepFamily(parentId: number, out: StageOutcome): Promise<void> {
  const [parent] = await q<ParentRow & { k_family: string | null; p_family: string | null }>(
    `SELECT d.*, kv.event_id AS k_family, pv.raw->>'question' AS p_family FROM pair_decisions d ${FAMILY_JOIN} WHERE d.id = $1`,
    [parentId],
  );
  if (!parent?.k_family || !parent.p_family) return;
  const waiting = await q<QueueRow>(
    `SELECT d.kalshi_market_id, d.polyus_market_id, d.kalshi_text_hash, d.polyus_text_hash, d.score::text, d.shared_terms, d.triage_note
     FROM pair_queue d ${FAMILY_JOIN}
     WHERE kv.event_id = $1 AND pv.raw->>'question' = $2`,
    [parent.k_family, parent.p_family],
  );
  const ruledOut =
    parent.verdict === "match"
      ? await q<QueueRow>(
          `SELECT d.kalshi_market_id, d.polyus_market_id, d.kalshi_text_hash, d.polyus_text_hash,
             coalesce(d.candidate_score, 0)::text AS score, d.shared_terms, NULL::text AS triage_note
           FROM pair_decisions d ${FAMILY_JOIN}
           WHERE d.stage = 'triage' AND kv.event_id = $1 AND pv.raw->>'question' = $2
             AND ${TEXT_HASH_SQL("kv")} = d.kalshi_text_hash AND ${TEXT_HASH_SQL("pv")} = d.polyus_text_hash
             AND NOT km.resolved AND NOT pm.resolved AND ${LATEST_FOR_PAIR}`,
          [parent.k_family, parent.p_family],
        )
      : [];
  const sample: string[] = [];
  let reused = 0;
  for (const row of [...waiting, ...ruledOut]) {
    const kalshi = (await loadTexts("kalshi", [row.kalshi_market_id])).get(row.kalshi_market_id);
    const polyus = (await loadTexts("polyus", [row.polyus_market_id])).get(row.polyus_market_id);
    if (!kalshi || !polyus || kalshi.textHash !== row.kalshi_text_hash || polyus.textHash !== row.polyus_text_hash) continue;
    const res = await tryInherit(row, kalshi, polyus, parent);
    if (!res) continue;
    reused += 1;
    out.reused += 1;
    out.decided += 1;
    if (res.verdict === "match") out.matches += 1;
    if (res.verdict === "near_miss") out.nearMisses += 1;
    if (sample.length < 6) sample.push(`${row.kalshi_market_id} / ${row.polyus_market_id}`);
  }
  if (reused) logLine({ pairFamily: { fromDecision: parentId, verdict: parent.verdict, reusedFor: reused, sample } });
}

const retryable = `(last_attempt_at IS NULL OR last_attempt_at < now() - make_interval(mins => ${PAIR_RULES.retryAfterMinutes - RUN_SLACK_MINUTES}))`;

/**
 * First pass with the cheap model: one request per Polymarket US market with
 * its candidates. "plausible" pairs move on to the final check; the rest are
 * logged as near-misses or different, with the reason.
 */
export async function runTriage(hasTime: () => boolean, maxMarkets = 200): Promise<StageOutcome> {
  const out = blankOutcome();
  const settings = await getSettings();
  const groups = await q<{ polyus_market_id: string }>(
    `SELECT polyus_market_id FROM pair_queue WHERE stage = 'triage' AND ${retryable}
     GROUP BY polyus_market_id ORDER BY max(score) DESC, min(attempts) ASC LIMIT $1`,
    [maxMarkets],
  );
  const CONCURRENCY = 3;
  for (let i = 0; i < groups.length && hasTime() && !out.stopped; i += CONCURRENCY) {
    const wave = groups.slice(i, i + CONCURRENCY);
    await Promise.all(
      wave.map(async (g) => {
        const rows = await q<QueueRow>(
          `SELECT kalshi_market_id, polyus_market_id, kalshi_text_hash, polyus_text_hash, score::text, shared_terms, triage_note
           FROM pair_queue WHERE stage = 'triage' AND polyus_market_id = $1 ORDER BY score DESC LIMIT $2`,
          [g.polyus_market_id, CANDIDATE_RULES.topK],
        );
        if (rows.length === 0) return;
        const pText = (await loadTexts("polyus", [g.polyus_market_id])).get(g.polyus_market_id);
        const kTexts = await loadTexts("kalshi", rows.map((r) => r.kalshi_market_id));
        // If the text changed since queueing, the queued row is out of date.
        const fresh = rows.filter(
          (r) => pText && pText.textHash === r.polyus_text_hash && kTexts.get(r.kalshi_market_id)?.textHash === r.kalshi_text_hash,
        );
        await dropStale(rows.filter((r) => !fresh.includes(r)));
        if (!pText || fresh.length === 0) return;
        // A sibling pair the AI has already checked carefully answers this one for free.
        for (const r of [...fresh]) {
          const res = await tryInherit(r, kTexts.get(r.kalshi_market_id)!, pText);
          if (!res) continue;
          fresh.splice(fresh.indexOf(r), 1);
          out.reused += 1;
          out.decided += 1;
          if (res.verdict === "match") out.matches += 1;
          if (res.verdict === "near_miss") out.nearMisses += 1;
        }
        if (fresh.length === 0) return;

        out.asked += 1;
        const res = await aiStructured({
          purpose: "gap.triage",
          model: settings.ai.triageModel,
          system: TRIAGE_SYSTEM,
          user: triageUserText(pText, fresh.map((r) => kTexts.get(r.kalshi_market_id)!)),
          schema: TriageSchema,
          maxTokens: AI_CALL_RULES.triage.maxTokens,
          effort: AI_CALL_RULES.triage.effort,
          timeoutMs: 25_000,
        });
        out.costUsd += res.costUsd;
        if (!res.ok) {
          if (HALTING.includes(res.kind)) {
            out.stopped = res.kind;
            out.stoppedMessage = res.message;
            return;
          }
          if (res.kind === "refused") {
            // The cheap model declined. Do not lose the candidates: pass them all to the careful check.
            await q(
              `UPDATE pair_queue SET stage = 'final', triage_note = 'first pass declined; sent to the careful check'
               WHERE stage = 'triage' AND polyus_market_id = $1`,
              [g.polyus_market_id],
            );
            await logFallback("gap.matching", `First-pass model declined for ${g.polyus_market_id}; its ${fresh.length} candidate(s) go straight to the careful check`);
            out.passedOn += fresh.length;
            return;
          }
          out.errors += 1;
          await noteFailure(fresh, res.message);
          return;
        }
        const byNumber = new Map(res.value.candidates.map((c) => [c.number, c]));
        logLine({
          pairFirstPass: {
            polyus: g.polyus_market_id,
            polyusTitle: clipText(pText.title, 140),
            candidates: fresh.map((r, n) => ({
              kalshi: r.kalshi_market_id,
              kalshiTitle: clipText(`${kTexts.get(r.kalshi_market_id)!.title} ${kTexts.get(r.kalshi_market_id)!.subtitle ?? ""}`, 140),
              verdict: byNumber.get(n + 1)?.verdict ?? "no answer",
              reason: clipText(byNumber.get(n + 1)?.reason, 200),
            })),
          },
        });
        for (let n = 0; n < fresh.length; n++) {
          const row = fresh[n]!;
          const ans = byNumber.get(n + 1);
          if (!ans || ans.verdict === "plausible") {
            // No answer for a candidate counts as "not ruled out".
            await q(
              "UPDATE pair_queue SET stage = 'final', triage_note = $3 WHERE kalshi_market_id = $1 AND polyus_market_id = $2",
              [row.kalshi_market_id, row.polyus_market_id, ans?.reason ?? "first pass gave no answer for this candidate"],
            );
            out.passedOn += 1;
            continue;
          }
          await decide({
            row, kalshi: kTexts.get(row.kalshi_market_id)!, polyus: pText, stage: "triage", verdict: ans.verdict, polarity: null,
            sameOutcome: null, sameOutcomeWhy: null, sameRules: null, sameRulesWhy: null, sameDeadline: null,
            sameDeadlineWhy: null, residualRisk: null, summary: ans.reason, aiModel: res.model, promptVersion: TRIAGE_PROMPT_VERSION,
          });
          out.decided += 1;
          if (ans.verdict === "near_miss") out.nearMisses += 1;
        }
      }),
    );
  }
  return out;
}

/** The careful check with the strong model: one request per pair. */
export async function runFinal(hasTime: () => boolean, maxPairs = 60): Promise<StageOutcome> {
  const out = blankOutcome();
  const settings = await getSettings();
  const pending = (await finalQueue()).slice(0, maxPairs);
  const CONCURRENCY = 3;
  while (pending.length && hasTime() && !out.stopped) {
    // Never ask about two pairs of the same two events at once: the first
    // answer decides its siblings, so the others are not asked at all.
    const wave: FinalRow[] = [];
    const families = new Set<string>();
    for (let i = 0; i < pending.length && wave.length < CONCURRENCY; ) {
      const r = pending[i]!;
      if (r.family && families.has(r.family)) {
        i += 1;
        continue;
      }
      if (r.family) families.add(r.family);
      wave.push(r);
      pending.splice(i, 1);
    }
    await Promise.all(
      wave.map(async (row) => {
        // A sibling's answer earlier in this run may already have decided this pair.
        const [still] = await q<{ n: string }>(
          "SELECT count(*)::text AS n FROM pair_queue WHERE kalshi_market_id = $1 AND polyus_market_id = $2 AND stage = 'final'",
          [row.kalshi_market_id, row.polyus_market_id],
        );
        if (still?.n !== "1") return;
        const kalshi = (await loadTexts("kalshi", [row.kalshi_market_id])).get(row.kalshi_market_id);
        const polyus = (await loadTexts("polyus", [row.polyus_market_id])).get(row.polyus_market_id);
        if (!kalshi || !polyus || kalshi.textHash !== row.kalshi_text_hash || polyus.textHash !== row.polyus_text_hash) {
          await dropStale([row]);
          return;
        }
        const sibling = await tryInherit(row, kalshi, polyus);
        if (sibling) {
          out.reused += 1;
          out.decided += 1;
          if (sibling.verdict === "match") out.matches += 1;
          if (sibling.verdict === "near_miss") out.nearMisses += 1;
          return;
        }
        out.asked += 1;
        const res = await aiStructured({
          purpose: "gap.final",
          model: settings.ai.finalModel,
          system: FINAL_SYSTEM,
          user: finalUserText(kalshi, polyus),
          schema: FinalSchema,
          maxTokens: AI_CALL_RULES.final.maxTokens,
          effort: AI_CALL_RULES.final.effort,
          timeoutMs: 75_000,
          useFallbacks: true,
        });
        out.costUsd += res.costUsd;
        if (!res.ok) {
          if (HALTING.includes(res.kind)) {
            out.stopped = res.kind;
            out.stoppedMessage = res.message;
            return;
          }
          out.errors += 1;
          await noteFailure([row], res.message);
          return;
        }
        const a = res.value;
        const gate = gateFinal(a);
        if (gate.gateNote) await logFallback("gap.matching", `${row.kalshi_market_id} / ${row.polyus_market_id}: ${gate.gateNote}`);
        const decisionId = await decide({
          row, kalshi, polyus, stage: "final", verdict: gate.verdict, polarity: gate.polarity,
          sameOutcome: a.same_outcome, sameOutcomeWhy: a.same_outcome_why, sameRules: a.same_source_and_rules,
          sameRulesWhy: a.same_source_and_rules_why, sameDeadline: a.same_deadline, sameDeadlineWhy: a.same_deadline_why,
          residualRisk: differencesText(a), summary: gate.gateNote ? `${a.summary} (${gate.gateNote})` : a.summary,
          aiModel: res.model, promptVersion: FINAL_PROMPT_VERSION,
        });
        out.decided += 1;
        if (gate.verdict === "match") out.matches += 1;
        if (gate.verdict === "near_miss") out.nearMisses += 1;
        logLine({
          pairCheck: {
            decision: decisionId,
            verdict: gate.verdict,
            polarity: gate.polarity,
            quotedRoom: row.room,
            kalshi: row.kalshi_market_id,
            kalshiTitle: clipText(`${kalshi.title} ${kalshi.subtitle ?? ""}`, 160),
            polyus: row.polyus_market_id,
            polyusTitle: clipText(polyus.title, 160),
            sameOutcome: a.same_outcome,
            sameRules: a.same_source_and_rules,
            sameDeadline: a.same_deadline,
            summary: clipText(a.summary, 400),
            failedCheck: clipText(
              !a.same_outcome ? a.same_outcome_why : !a.same_source_and_rules ? a.same_source_and_rules_why : !a.same_deadline ? a.same_deadline_why : "",
              300,
            ),
            differences: clipText(differencesText(a), 400),
            model: res.model,
          },
        });
        await sweepFamily(decisionId, out);
      }),
    );
  }
  return out;
}

type FinalRow = QueueRow & { attempts: number; room: number | null; family: string | null };

/**
 * Pairs waiting for the careful check, in the order they will be asked:
 * see PAIR_RULES.carefulCheckOrder. The prices are each market's last logged
 * quote; they only set the order.
 */
export async function finalQueue(): Promise<FinalRow[]> {
  const last = (venue: "kalshi" | "polyus", col: string) =>
    `LEFT JOIN LATERAL (SELECT s.yes_bid, s.yes_ask FROM price_snapshots s
       WHERE s.venue = '${venue}' AND s.market_id = pq.${col} ORDER BY s.read_at DESC LIMIT 1) ${venue[0]} ON true`;
  const rows = await q<
    QueueRow & { attempts: number; k_bid: string | null; k_ask: string | null; p_bid: string | null; p_ask: string | null; k_family: string | null; p_family: string | null; recheck: boolean }
  >(
    `SELECT pq.kalshi_market_id, pq.polyus_market_id, pq.kalshi_text_hash, pq.polyus_text_hash, pq.score::text, pq.shared_terms,
       pq.triage_note, pq.attempts, k.yes_bid AS k_bid, k.yes_ask AS k_ask, p.yes_bid AS p_bid, p.yes_ask AS p_ask,
       kv.event_id AS k_family, pv.raw->>'question' AS p_family,
       EXISTS (SELECT 1 FROM pair_decisions d WHERE d.kalshi_market_id = pq.kalshi_market_id
         AND d.polyus_market_id = pq.polyus_market_id AND d.stage = 'final' AND d.verdict = 'match') AS recheck
     FROM pair_queue pq ${last("kalshi", "kalshi_market_id")} ${last("polyus", "polyus_market_id")}
     LEFT JOIN markets km ON km.venue = 'kalshi' AND km.market_id = pq.kalshi_market_id
     LEFT JOIN market_versions kv ON kv.id = km.latest_version_id
     LEFT JOIN markets pm ON pm.venue = 'polyus' AND pm.market_id = pq.polyus_market_id
     LEFT JOIN market_versions pv ON pv.id = pm.latest_version_id
     WHERE pq.stage = 'final' AND ${retryable.replace(/last_attempt_at/g, "pq.last_attempt_at")}`,
  );
  return rows
    .map((r) => ({
      ...r,
      room: quotedRoom({ bid: num(r.k_bid), ask: num(r.k_ask) }, { bid: num(r.p_bid), ask: num(r.p_ask) }),
      family: r.k_family && r.p_family ? `${r.k_family}|${r.p_family}` : null,
    }))
    .sort(
      (a, b) =>
        a.attempts - b.attempts ||
        // Pairs once confirmed under an older prompt are checked again first: the gap desk trades on them.
        Number(b.recheck) - Number(a.recheck) ||
        (b.room ?? -Infinity) - (a.room ?? -Infinity) ||
        Number(b.score) - Number(a.score) ||
        a.kalshi_market_id.localeCompare(b.kalshi_market_id),
    );
}

export async function queueCounts(): Promise<{ triage: number; final: number; failing: number }> {
  const [r] = await q<{ triage: string; final: string; failing: string }>(
    `SELECT count(*) FILTER (WHERE stage = 'triage')::text AS triage,
       count(*) FILTER (WHERE stage = 'final')::text AS final,
       count(*) FILTER (WHERE attempts >= 3)::text AS failing
     FROM pair_queue`,
  );
  return { triage: Number(r?.triage ?? 0), final: Number(r?.final ?? 0), failing: Number(r?.failing ?? 0) };
}

// ---- reading pairs ----

export interface PairRow {
  decisionId: number;
  decidedAt: Date;
  kalshiMarketId: string;
  polyusMarketId: string;
  kalshiTitle: string;
  polyusTitle: string;
  category: string;
  stage: "triage" | "final";
  verdict: "match" | "near_miss" | "different";
  polarity: "same" | "inverted" | null;
  sameOutcome: boolean | null;
  sameOutcomeWhy: string | null;
  sameRules: boolean | null;
  sameRulesWhy: string | null;
  sameDeadline: boolean | null;
  sameDeadlineWhy: string | null;
  residualRisk: string | null;
  summary: string;
  score: number | null;
  aiModel: string;
  promptVersion: string;
  /** False when either market's text has changed since the decision, or a market has closed. */
  current: boolean;
  /** Set when this decision was taken from an AI-checked sibling pair with the same wording. */
  inheritedFrom: number | null;
  kalshiCloseTime: Date | null;
  polyusCloseTime: Date | null;
}

interface PairDbRow {
  [k: string]: unknown;
}

const PAIR_SELECT = `
  WITH latest AS (
    SELECT DISTINCT ON (kalshi_market_id, polyus_market_id) *
    FROM pair_decisions ORDER BY kalshi_market_id, polyus_market_id, id DESC
  )
  SELECT d.*, kv.title AS kalshi_title, pv.title AS polyus_title, km.category,
    km.close_time AS kalshi_close_time, pm.close_time AS polyus_close_time,
    (${TEXT_HASH_SQL("kv")} = d.kalshi_text_hash AND ${TEXT_HASH_SQL("pv")} = d.polyus_text_hash
      AND NOT km.resolved AND NOT pm.resolved
      AND (km.status IS NULL OR km.status IN ${OPEN_STATUS}) AND (pm.status IS NULL OR pm.status IN ${OPEN_STATUS})
      AND (km.close_time IS NULL OR km.close_time > now()) AND (pm.close_time IS NULL OR pm.close_time > now())) AS current,
    (d.stage <> 'final' OR d.prompt_version = '${FINAL_PROMPT_VERSION}') AS current_prompt
  FROM latest d
  JOIN markets km ON km.venue = 'kalshi' AND km.market_id = d.kalshi_market_id
  JOIN market_versions kv ON kv.id = km.latest_version_id
  JOIN markets pm ON pm.venue = 'polyus' AND pm.market_id = d.polyus_market_id
  JOIN market_versions pv ON pv.id = pm.latest_version_id`;

function toPair(r: PairDbRow): PairRow {
  return {
    decisionId: Number(r.id),
    decidedAt: new Date(r.decided_at as string),
    kalshiMarketId: r.kalshi_market_id as string,
    polyusMarketId: r.polyus_market_id as string,
    kalshiTitle: r.kalshi_title as string,
    polyusTitle: r.polyus_title as string,
    category: r.category as string,
    stage: r.stage as PairRow["stage"],
    verdict: r.verdict as PairRow["verdict"],
    polarity: (r.polarity as PairRow["polarity"]) ?? null,
    sameOutcome: (r.same_outcome as boolean | null) ?? null,
    sameOutcomeWhy: (r.same_outcome_why as string | null) ?? null,
    sameRules: (r.same_rules as boolean | null) ?? null,
    sameRulesWhy: (r.same_rules_why as string | null) ?? null,
    sameDeadline: (r.same_deadline as boolean | null) ?? null,
    sameDeadlineWhy: (r.same_deadline_why as string | null) ?? null,
    residualRisk: (r.residual_risk as string | null) ?? null,
    summary: r.summary as string,
    score: r.candidate_score === null || r.candidate_score === undefined ? null : Number(r.candidate_score),
    aiModel: r.ai_model as string,
    promptVersion: r.prompt_version as string,
    current: r.current as boolean,
    inheritedFrom: r.inherited_from === null || r.inherited_from === undefined ? null : Number(r.inherited_from),
    kalshiCloseTime: r.kalshi_close_time ? new Date(r.kalshi_close_time as string) : null,
    polyusCloseTime: r.polyus_close_time ? new Date(r.polyus_close_time as string) : null,
  };
}

/**
 * Confirmed pairs that are still valid: the ones the gap scan may act on.
 * A match counts only while both texts are unchanged and it was made under
 * the careful-check prompt in force now.
 */
export async function activePairs(): Promise<PairRow[]> {
  const rows = await q<PairDbRow>(
    `SELECT * FROM (${PAIR_SELECT}) x WHERE verdict = 'match' AND current AND current_prompt ORDER BY decided_at DESC`,
  );
  return rows.map(toPair);
}

export async function listPairs(verdict: PairRow["verdict"], limit = 200): Promise<PairRow[]> {
  const rows = await q<PairDbRow>(
    `SELECT * FROM (${PAIR_SELECT}) x WHERE verdict = $1 ORDER BY (stage = 'final') DESC, decided_at DESC LIMIT $2`,
    [verdict, limit],
  );
  return rows.map(toPair);
}

/** Keep the watch list in step with the pairs: unpin markets whose pair is no longer active. */
export async function syncPairWatch(): Promise<void> {
  const active = await activePairs();
  const k = active.map((a) => a.kalshiMarketId);
  const p = active.map((a) => a.polyusMarketId);
  await q(
    `UPDATE markets SET watched = false, watch_reason = NULL
     WHERE watch_reason = 'pair'
       AND NOT ((venue = 'kalshi' AND market_id = ANY($1::text[])) OR (venue = 'polyus' AND market_id = ANY($2::text[])))`,
    [k, p],
  );
  await q(
    `UPDATE markets SET watched = true, watch_reason = 'pair'
     WHERE (venue = 'kalshi' AND market_id = ANY($1::text[])) OR (venue = 'polyus' AND market_id = ANY($2::text[]))`,
    [k, p],
  );
}
