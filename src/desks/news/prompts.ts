// RULES (prompts and schemas): the two AI readings behind a news call.
// Any change to this text changes the rules version stamped on every call.

import { z } from "zod";
import { contentHash } from "@/lib/hash";

export const NEWS_TRIAGE_SYSTEM = `You help a research tool that watches prediction markets. A text search has paired news headlines with markets that share some words. Most pairs are coincidences: a headline that merely mentions a person or place named in a market says nothing about that market.

For each numbered pair you get a headline (with its short summary and source) and a market (its title and the start of its rules). Say how the headline bears on the market:
- "direct": the headline reports something about the very event the market settles on, so a reader would expect the market's odds to move. Example: the market asks whether an official will leave a post, and the headline reports that a successor was named.
- "related": same subject, but it does not report anything that changes what the market settles on. Background, opinion, analysis, a recap of things already known, or a routine statement.
- "unrelated": the shared words are a coincidence.

A slower, more careful reading follows for every "direct" pair, and it costs far more than you do. Choose "direct" only when the headline itself reports a development about the market's own question. When in doubt between "direct" and "related", choose "related".

Give one short plain sentence of reason for each pair. Judge only from the text you are given; do not use anything you may know from elsewhere about what happened later. Return one entry for every pair number you were shown.`;

export const NEWS_FINAL_SYSTEM = `You are reading news for a paper-trading research tool. You get one prediction market (its title, its exact resolution rules, when it closes) and one or more fresh headlines that a first pass judged to bear directly on it. You also get the market's own price for YES just before the first of these headlines came out.

Your job is to say which way, and how firmly, the news moves the chance that this market resolves YES, compared with that price. You are not asked for a probability. The tool applies a fixed step to the market's own price, so the only things that matter are the direction and which of the levels below fits.

Read the rules text closely. A headline matters only through what the rules say settles the market. Watch for the difference between an announcement and the event itself, between a proposal and a decision, and between a named source the rules require and other reports.

First decide whether the headlines report something new: a development, decision, result or official statement. Opinion pieces, analysis, explainers, previews, live-blog summaries of the day, and recaps of things that were already known are not new, however prominent.

Then choose one effect:
- "settles_yes": the headlines report, as fact, the very thing the rules say resolves the market YES. Nothing further needs to happen.
- "settles_no": the same for NO, including that the thing can no longer happen in time.
- "strong_yes" / "strong_no": a decisive step toward that outcome has happened, although the market is not settled yet.
- "lean_yes" / "lean_no": the news makes that outcome somewhat more likely, and a reasonable trader would expect the price to move a little.
- "none": nothing new, not actually about what settles the market, already implied by the price, or too unclear to say.

Be conservative. Markets usually learn of news before a feed publishes it, and the price you were given may already reflect it; if the news looks like something traders would have known before that price, choose "none". A wrong "settles" is the costly mistake: use it only when the rules text and the headline leave no room.

Give:
- is_new and a short why,
- effect,
- driver: the number of the headline your answer rests on most,
- why: one or two plain sentences a non-expert can read, pointing to the rules text.

Judge only from the text you are given; do not use anything you may know from elsewhere about what happened later. Use plain everyday language. Write "about" rather than the "~" sign. Do not give trading advice.`;

export const NewsTriageSchema = z.object({
  pairs: z.array(
    z.object({
      number: z.number(),
      bears_on: z.enum(["direct", "related", "unrelated"]),
      reason: z.string(),
    }),
  ),
});
export type NewsTriageAnswer = z.infer<typeof NewsTriageSchema>;

export const NewsFinalSchema = z.object({
  is_new: z.boolean(),
  is_new_why: z.string(),
  effect: z.enum(["settles_yes", "strong_yes", "lean_yes", "none", "lean_no", "strong_no", "settles_no"]),
  driver: z.number(),
  why: z.string(),
});
export type NewsFinalAnswer = z.infer<typeof NewsFinalSchema>;

const schemaText = (s: z.ZodType) => JSON.stringify(z.toJSONSchema(s));

export const NEWS_TRIAGE_PROMPT_VERSION = `news.triage.v1#${contentHash(NEWS_TRIAGE_SYSTEM + schemaText(NewsTriageSchema)).slice(0, 8)}`;
export const NEWS_FINAL_PROMPT_VERSION = `news.final.v1#${contentHash(NEWS_FINAL_SYSTEM + schemaText(NewsFinalSchema)).slice(0, 8)}`;

export const NEWS_PROMPT_FINGERPRINTS = {
  "news.triage": contentHash(NEWS_TRIAGE_SYSTEM + schemaText(NewsTriageSchema)).slice(0, 16),
  "news.final": contentHash(NEWS_FINAL_SYSTEM + schemaText(NewsFinalSchema)).slice(0, 16),
} as const;

export const NEWS_AI_RULES = {
  triage: { effort: "low" as const, maxTokens: 3000, rulesChars: 500 },
  final: { effort: "high" as const, maxTokens: 6000, rulesChars: 5000 },
} as const;

export interface Headline {
  title: string;
  summary: string | null;
  feedName: string;
  /** ISO time this tool first saw it. */
  firstSeenAt: string;
}

export interface NewsMarketText {
  title: string;
  subtitle: string | null;
  rulesPrimary: string | null;
  rulesSecondary: string | null;
  closeTime: string | null;
}

const clip = (s: string | null, n: number) => {
  const t = (s ?? "").trim();
  return t.length > n ? `${t.slice(0, n)} [cut]` : t;
};
const or = (s: string | null | undefined, alt = "not given") => (s && String(s).trim() ? String(s) : alt);

export function newsTriageText(pairs: { headline: Headline; market: NewsMarketText }[]): string {
  const n = NEWS_AI_RULES.triage.rulesChars;
  return pairs
    .map((p, i) =>
      [
        `[${i + 1}] HEADLINE (${p.headline.feedName}): ${p.headline.title}`,
        `    Summary: ${or(p.headline.summary, "none")}`,
        `    MARKET: ${p.market.title}${p.market.subtitle ? ` (${p.market.subtitle})` : ""}`,
        `    Rules (start): ${or(clip(p.market.rulesPrimary, n))}`,
      ].join("\n"),
    )
    .join("\n\n");
}

export function newsFinalText(market: NewsMarketText, priceThen: number, headlines: Headline[]): string {
  const n = NEWS_AI_RULES.final.rulesChars;
  return [
    "MARKET",
    `Title: ${market.title}`,
    `Detail: ${or(market.subtitle)}`,
    `Closes: ${or(market.closeTime)}`,
    "Resolution rules (verbatim):",
    or(clip(market.rulesPrimary, n), "The exchange gave no rules text."),
    market.rulesSecondary?.trim() ? `Further rules (verbatim):\n${clip(market.rulesSecondary, n)}` : "",
    "",
    `The market's price for YES just before the first headline below came out: about ${Math.round(priceThen * 100)} cents.`,
    "",
    "HEADLINES (newest first)",
    ...headlines.map((h, i) => `[${i + 1}] ${h.feedName}, first seen ${h.firstSeenAt}: ${h.title}\n    Summary: ${or(h.summary, "none")}`),
  ]
    .filter((l) => l !== "")
    .join("\n");
}
