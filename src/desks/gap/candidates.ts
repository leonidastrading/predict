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

/**
 * For each Polymarket US market, the Kalshi markets that read most alike.
 * Similarity is the cosine of the two word sets weighted by rarity (IDF).
 */
export function findCandidates(polyus: MatchDoc[], kalshi: MatchDoc[], rules: { [K in keyof typeof CANDIDATE_RULES]: number } = CANDIDATE_RULES): Candidate[] {
  const kTokens = kalshi.map((d) => tokenize(d.text));
  const pTokens = polyus.map((d) => tokenize(d.text));
  const total = kalshi.length + polyus.length;
  const df = new Map<string, number>();
  for (const toks of [...kTokens, ...pTokens]) for (const t of toks) df.set(t, (df.get(t) ?? 0) + 1);
  const idf = (t: string) => Math.log(1 + total / (df.get(t) ?? 1));
  const commonAbove = Math.max(rules.maxDocShare * total, rules.minCommonDocs);
  const tooCommon = (t: string) => (df.get(t) ?? 0) > commonAbove;

  // Inverted index over Kalshi markets, skipping words too common to matter.
  const index = new Map<string, number[]>();
  const kNorm = kTokens.map((toks, i) => {
    let sum = 0;
    for (const t of toks) {
      const w = idf(t);
      sum += w * w;
      if (tooCommon(t)) continue;
      const list = index.get(t);
      if (list) list.push(i);
      else index.set(t, [i]);
    }
    return Math.sqrt(sum);
  });

  const out: Candidate[] = [];
  const maxGapMs = rules.maxCloseGapDays * 86_400_000;
  polyus.forEach((p, pi) => {
    const toks = pTokens[pi]!;
    if (toks.length === 0) return;
    let pSum = 0;
    for (const t of toks) pSum += idf(t) ** 2;
    const pNorm = Math.sqrt(pSum);
    const acc = new Map<number, number>();
    for (const t of toks) {
      const list = index.get(t);
      if (!list) continue;
      const w2 = idf(t) ** 2;
      for (const ki of list) acc.set(ki, (acc.get(ki) ?? 0) + w2);
    }
    const scored: { ki: number; score: number }[] = [];
    for (const [ki, dot] of acc) {
      const score = dot / (pNorm * kNorm[ki]!);
      if (score < rules.minScore) continue;
      const k = kalshi[ki]!;
      if (p.closeTime && k.closeTime && Math.abs(p.closeTime.getTime() - k.closeTime.getTime()) > maxGapMs) continue;
      scored.push({ ki, score });
    }
    scored.sort((a, b) => b.score - a.score || kalshi[a.ki]!.id.localeCompare(kalshi[b.ki]!.id));
    const best = scored[0]?.score ?? 0;
    for (const s of scored.slice(0, rules.topK)) {
      if (s.score < best * rules.keepWithinOfBest) break;
      const kSet = new Set(kTokens[s.ki]!);
      const shared = toks
        .filter((t) => kSet.has(t))
        .sort((a, b) => idf(b) - idf(a))
        .slice(0, 8);
      out.push({ polyusId: p.id, kalshiId: kalshi[s.ki]!.id, score: Math.round(s.score * 1000) / 1000, shared });
    }
  });
  return out;
}
