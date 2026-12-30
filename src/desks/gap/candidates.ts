// RULES (gates): how cross-venue candidates are found before any AI is asked.
// Plain, deterministic text matching: each market becomes a bag of meaningful
// words and numbers; rare words count for more; the best-scoring Kalshi
// markets for each Polymarket US market become candidates. This only decides
// what gets looked at. It never decides that two markets match.

export const CANDIDATE_RULES = {
  /** Candidates kept per Polymarket US market. */
  topK: 3,
  /** Lowest similarity (0 to 1) worth a look. */
  minScore: 0.5,
  /** Words that appear in more than this share of markets carry no signal... */
  maxDocShare: 0.08,
  /** ...provided they also appear in at least this many markets (keeps small catalogues working). */
  minCommonDocs: 50,
  /** Close times further apart than this are not the same deadline. */
  maxCloseGapDays: 45,
  /** A second or third candidate must score at least this share of the best one. */
  keepWithinOfBest: 0.8,
} as const;

const STOP = new Set(
  (
    "a an the of in on at by to for from with and or not no yes be is are was were will would should could " +
    "this that these those it its their his her who what which when where how than then as if any all " +
    "before after during between above below over under more less least most up down out into per vs " +
    "market markets resolve resolves resolved contract event happen happens occur occurs"
  ).split(" "),
);

const MONTHS: Record<string, string> = {
  jan: "january", feb: "february", mar: "march", apr: "april", jun: "june", jul: "july", aug: "august",
  sep: "september", sept: "september", oct: "october", nov: "november", dec: "december",
};

/** "100,000" -> "100000", "100k" -> "100000", "1.5m" -> "1500000", "3.50" -> "3.5". */
function normaliseNumber(tok: string): string | null {
  const m = /^\$?(\d+(?:\.\d+)?)([kmb])?%?$/.exec(tok);
  if (!m) return null;
  let n = Number(m[1]);
  if (!Number.isFinite(n)) return null;
  if (m[2] === "k") n *= 1e3;
  else if (m[2] === "m") n *= 1e6;
  else if (m[2] === "b") n *= 1e9;
  return String(Math.round(n * 1e6) / 1e6);
}

export function tokenize(text: string): string[] {
  const out = new Set<string>();
  const cleaned = text
    .toLowerCase()
    .replace(/(\d),(?=\d{3}\b)/g, "$1") // 100,000 -> 100000
    .replace(/[^a-z0-9.$%]+/g, " ");
  for (let tok of cleaned.split(" ")) {
    tok = tok.replace(/^\.+|\.+$/g, "");
    if (!tok) continue;
    const n = normaliseNumber(tok);
    if (n !== null) {
      out.add(n);
      continue;
    }
    tok = tok.replace(/[.$%]/g, "");
    if (tok.length < 2 || STOP.has(tok)) continue;
    tok = MONTHS[tok] ?? tok;
    // Crude plural folding so "rates" meets "rate".
    if (tok.length > 4 && tok.endsWith("s") && !tok.endsWith("ss")) tok = tok.slice(0, -1);
    out.add(tok);
  }
  return [...out];
}

export interface MatchDoc {
  id: string;
  text: string;
  closeTime: Date | null;
}

export interface Candidate {
  polyusId: string;
  kalshiId: string;
  score: number;
  /** The rare words and numbers both markets share, strongest first. */
  shared: string[];
}

type CandidateRules = { [K in keyof typeof CANDIDATE_RULES]: number };

/**
 * For each Polymarket US market, the Kalshi markets that read most alike.
 * Similarity is the cosine of the two word sets weighted by rarity (IDF).
 *
 * Written as steps, handing back control between them, because every job
 * shares one server process: an hourly search over about 90,000 markets that
 * never paused once held all the other jobs up for over a minute. Words are
 * numbered and scores kept in flat arrays, which is also far quicker.
 */
function* searchSteps(polyus: MatchDoc[], kalshi: MatchDoc[], rules: CandidateRules): Generator<void, Candidate[]> {
  const idOf = new Map<string, number>();
  const words: string[] = [];
  const df: number[] = [];
  const number = (d: MatchDoc) =>
    tokenize(d.text).map((t) => {
      let id = idOf.get(t);
      if (id === undefined) {
        id = words.length;
        idOf.set(t, id);
        words.push(t);
        df.push(0);
      }
      df[id]! += 1;
      return id;
    });
  const kToks: number[][] = [];
  for (const d of kalshi) {
    kToks.push(number(d));
    yield;
  }
  const pToks: number[][] = [];
  for (const d of polyus) {
    pToks.push(number(d));
    yield;
  }
  const total = kalshi.length + polyus.length;
  const idf = Float64Array.from(df, (n) => Math.log(1 + total / n));
  const commonAbove = Math.max(rules.maxDocShare * total, rules.minCommonDocs);

  // Inverted index over Kalshi markets, skipping words too common to matter.
  const index: (number[] | undefined)[] = new Array(words.length);
  const kNorm = new Float64Array(kalshi.length);
  const kClose = new Float64Array(kalshi.length);
  for (let i = 0; i < kalshi.length; i++) {
    let sum = 0;
    for (const t of kToks[i]!) {
      const w = idf[t]!;
      sum += w * w;
      if (df[t]! > commonAbove) continue;
      (index[t] ??= []).push(i);
    }
    kNorm[i] = Math.sqrt(sum);
    kClose[i] = kalshi[i]!.closeTime?.getTime() ?? NaN;
    yield;
  }

  const out: Candidate[] = [];
  const maxGapMs = rules.maxCloseGapDays * 86_400_000;
  const dot = new Float64Array(kalshi.length); // 0 means not met yet: every word's weight is above 0
  for (let pi = 0; pi < polyus.length; pi++) {
    yield;
    const p = polyus[pi]!;
    const toks = pToks[pi]!;
    if (toks.length === 0) continue;
    let pSum = 0;
    for (const t of toks) pSum += idf[t]! ** 2;
    const pNorm = Math.sqrt(pSum);
    const met: number[] = [];
    for (const t of toks) {
      const list = index[t];
      if (!list) continue;
      const w2 = idf[t]! ** 2;
      for (let j = 0; j < list.length; j++) {
        const ki = list[j]!;
        if (dot[ki] === 0) met.push(ki);
        dot[ki]! += w2;
      }
    }
    const pClose = p.closeTime?.getTime() ?? NaN;
    const scored: { ki: number; score: number }[] = [];
    for (const ki of met) {
      const score = dot[ki]! / (pNorm * kNorm[ki]!);
      dot[ki] = 0;
      if (score < rules.minScore) continue;
      if (Math.abs(pClose - kClose[ki]!) > maxGapMs) continue; // never true when either has no close time
      scored.push({ ki, score });
    }
    scored.sort((a, b) => b.score - a.score || kalshi[a.ki]!.id.localeCompare(kalshi[b.ki]!.id));
    const best = scored[0]?.score ?? 0;
    for (const s of scored.slice(0, rules.topK)) {
      if (s.score < best * rules.keepWithinOfBest) break;
      const kSet = new Set(kToks[s.ki]!);
      const shared = toks
        .filter((t) => kSet.has(t))
        .sort((a, b) => idf[b]! - idf[a]!)
        .slice(0, 8)
        .map((t) => words[t]!);
      out.push({ polyusId: p.id, kalshiId: kalshi[s.ki]!.id, score: Math.round(s.score * 1000) / 1000, shared });
    }
  }
  return out;
}

/** The search in one go, for small lists. */
export function findCandidates(polyus: MatchDoc[], kalshi: MatchDoc[], rules: CandidateRules = CANDIDATE_RULES): Candidate[] {
  const steps = searchSteps(polyus, kalshi, rules);
  for (;;) {
    const s = steps.next();
    if (s.done) return s.value;
  }
}

/** The same search, letting other work through every few milliseconds. Use this for whole catalogues. */
export async function findCandidatesInTurns(polyus: MatchDoc[], kalshi: MatchDoc[], rules: CandidateRules = CANDIDATE_RULES, sliceMs = 15): Promise<Candidate[]> {
  const steps = searchSteps(polyus, kalshi, rules);
  let from = performance.now();
  for (;;) {
    const s = steps.next();
    if (s.done) return s.value;
    if (performance.now() - from > sliceMs) {
      await new Promise<void>((done) => setImmediate(done));
      from = performance.now();
    }
  }
}
