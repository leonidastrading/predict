// RULES (gates): which markets a headline is even shown against, before any
// AI is asked. Plain, deterministic text matching: a market is a candidate
// when the headline covers enough of the market title's rarer words. This
// only decides what gets looked at. It never decides what a headline means.

import { tokenize } from "@/desks/gap/candidates";
import { NEWS_RULES } from "@/desks/news/rules";

export interface NewsDoc {
  id: number;
  text: string;
}

export interface MarketDoc {
  key: string;
  text: string;
}

export interface NewsCandidate {
  newsId: number;
  marketKey: string;
  /** Share of the market's rarity-weighted words found in the headline, 0 to 1. */
  score: number;
  shared: string[];
}

export function matchNews(news: NewsDoc[], markets: MarketDoc[], rules: Pick<typeof NEWS_RULES, "topK" | "minCover" | "minShared" | "maxDocShare" | "minCommonDocs"> = NEWS_RULES): NewsCandidate[] {
  const mTokens = markets.map((m) => tokenize(m.text));
  const df = new Map<string, number>();
  for (const toks of mTokens) for (const t of toks) df.set(t, (df.get(t) ?? 0) + 1);
  const total = Math.max(1, markets.length);
  // Rarity is measured among the markets: a word no market uses carries nothing here.
  const idf = (t: string) => Math.log(1 + total / (df.get(t) ?? 1));
  const commonAbove = Math.max(rules.maxDocShare * total, rules.minCommonDocs);
  const tooCommon = (t: string) => (df.get(t) ?? 0) > commonAbove;

  const index = new Map<string, number[]>();
  const weight = mTokens.map((toks, i) => {
    let sum = 0;
    for (const t of toks) {
      sum += idf(t) ** 2;
      if (tooCommon(t)) continue;
      const list = index.get(t);
      if (list) list.push(i);
      else index.set(t, [i]);
    }
    return sum;
  });

  const out: NewsCandidate[] = [];
  for (const n of news) {
    const acc = new Map<number, { dot: number; shared: string[] }>();
    for (const t of tokenize(n.text)) {
      const list = index.get(t);
      if (!list) continue;
      const w2 = idf(t) ** 2;
      for (const mi of list) {
        const a = acc.get(mi) ?? { dot: 0, shared: [] };
        a.dot += w2;
        a.shared.push(t);
        acc.set(mi, a);
      }
    }
    const scored: NewsCandidate[] = [];
    for (const [mi, a] of acc) {
      const score = weight[mi]! > 0 ? a.dot / weight[mi]! : 0;
      if (a.shared.length < rules.minShared || score < rules.minCover) continue;
      scored.push({
        newsId: n.id,
        marketKey: markets[mi]!.key,
        score: Math.round(score * 1000) / 1000,
        shared: a.shared.sort((x, y) => idf(y) - idf(x)).slice(0, 8),
      });
    }
    scored.sort((a, b) => b.score - a.score || a.marketKey.localeCompare(b.marketKey));
    out.push(...scored.slice(0, rules.topK));
  }
  return out;
}
