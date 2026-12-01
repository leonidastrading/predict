// RULES (prompts and schemas): the two AI checks behind a cross-venue match.
// Any change to this text changes the rules version stamped on every call.

import { z } from "zod";
import { contentHash } from "@/lib/hash";

export const TRIAGE_SYSTEM = `You help a research tool find prediction markets on two different exchanges that ask exactly the same question.

You will get one market from Polymarket US and up to three candidate markets from Kalshi that a text search found. For each candidate, decide whether it could be the same question as the Polymarket US market. This is a first pass: a slower, more careful check follows for anything you pass, so your job is to throw out the clear non-matches cheaply, not to make the final decision.

Two markets are the same question only when all three of these hold:
1. Same outcome: YES on one pays in exactly the same situations as YES on the other (or in exactly the opposite situations, which also counts). A different threshold, candidate, team, city, asset, date or range is a different outcome. "95 or more" and "more than 95" are different outcomes.
2. Same resolution source and rules: they settle on the same underlying fact from the same or an equivalent official source.
3. Same deadline: they cover the same period and settle on the same event or date.

Give each candidate one verdict:
- "plausible": nothing in the titles or rules shown makes them different questions, so send it to the careful check.
- "near_miss": it is about the same subject but the text shows it fails one of the three tests: for example a different threshold or boundary, a different named person, publication, city or asset, a different source, or a different date. Say which test and why.
- "different": it is a different question altogether.

The careful check costs far more than you do, so rule out every candidate the text shows to be different. Choose "plausible" only when you find no difference, or when the text shown is not enough to tell.

Keep each reason to one short plain sentence. Judge only from the text you are given. Return one entry for every candidate number you were shown.`;

export const FINAL_SYSTEM = `You are checking whether two prediction markets, one on Kalshi and one on Polymarket US, are the same question.

A paper-trading research tool will treat a confirmed pair as interchangeable: it will hold YES on one market and NO on the other and expect exactly one of them to pay. If the two markets can resolve differently, that position loses on both sides. So a false match is the costly mistake here, and missing a real match is cheap. Confirm a match only when the rules text supports it.

For each market you get the title, the exact resolution rules (verbatim from the exchange), the settlement sources, and the close and expected resolution times.

Check three things. Explain each in one or two plain sentences that point to the rules text.

1. Same outcome. YES on Kalshi must pay in exactly the same situations as YES on Polymarket US (polarity "same"), or in exactly the opposite situations (polarity "inverted": Kalshi YES pays exactly when Polymarket US NO pays). Watch for different thresholds or ranges, including boundary differences such as "95 or above" against "above 95"; different named people, teams, cities or assets; and a market that is one outcome of a multi-way question on one exchange but a plain yes/no question on the other. If you cannot tell which way the two line up, the polarity is "unclear".
   Judge what counts as YES, not how likely the difference is to matter. If one market counts a situation the other does not, the outcomes are different and this check fails, even when you think that situation is unlikely. Examples: one counts a run for any party's nomination and the other only one party's; one counts the whole year and the other only the time after the market opened; one counts an announcement and the other only the event itself.

2. Same resolution source and rules. They must settle on the same underlying fact, taken from the same source or from sources that cannot realistically disagree, such as the same official release. Different data providers, different measurement times, first-reported against revised figures, or different handling of an event that is postponed, cancelled or disputed are differences. A difference matters when a realistic situation exists in which the two markets would settle differently. Wording differences that could not change the result do not matter.

3. Same deadline. They must cover the same period and settle on the same event or cut-off. Close times a few days apart are fine when both wait for the same event. A different cut-off date for the thing being measured is not. Cut-offs a few hours apart on the same calendar day pass this check; mention them under residual_risk.

Then give:
- residual_risk: anything that could still make the two settle differently even if you call it a match, for example an early-close clause on one side, a "settle at fair price" clause, or different handling of a late or missing publication. This is for how the markets are run, not for what counts as YES: a difference in what counts as YES fails check 1 and is never only a residual risk. Write "None found." if there is nothing.
- verdict: "match" only if all three checks pass and the polarity is clear. "near_miss" if they are about the same subject but fail a check, or you cannot confirm a check from the text. "different" if they are different questions.
- summary: one or two plain sentences a non-expert can read, saying why they match or why they do not.

Use plain everyday language. Write "about" rather than the "~" sign. Do not give trading advice.`;

export const TriageSchema = z.object({
  candidates: z.array(
    z.object({
      number: z.number(),
      verdict: z.enum(["plausible", "near_miss", "different"]),
      reason: z.string(),
    }),
  ),
});
export type TriageAnswer = z.infer<typeof TriageSchema>;

export const FinalSchema = z.object({
  same_outcome: z.boolean(),
  same_outcome_why: z.string(),
  same_source_and_rules: z.boolean(),
  same_source_and_rules_why: z.string(),
  same_deadline: z.boolean(),
  same_deadline_why: z.string(),
  polarity: z.enum(["same", "inverted", "unclear"]),
  residual_risk: z.string(),
  verdict: z.enum(["match", "near_miss", "different"]),
  summary: z.string(),
});
export type FinalAnswer = z.infer<typeof FinalSchema>;

/** The schema shape is part of the prompt version too. */
const schemaText = (s: z.ZodType) => JSON.stringify(z.toJSONSchema(s));

export const TRIAGE_PROMPT_VERSION = `gap.triage.v1#${contentHash(TRIAGE_SYSTEM + schemaText(TriageSchema)).slice(0, 8)}`;
export const FINAL_PROMPT_VERSION = `gap.final.v2#${contentHash(FINAL_SYSTEM + schemaText(FinalSchema)).slice(0, 8)}`;

/** Everything about the two prompts that shapes a decision: text plus answer shape. */
export const PROMPT_FINGERPRINTS = {
  "gap.triage": contentHash(TRIAGE_SYSTEM + schemaText(TriageSchema)).slice(0, 16),
  "gap.final": contentHash(FINAL_SYSTEM + schemaText(FinalSchema)).slice(0, 16),
} as const;

export const AI_CALL_RULES = {
  triage: { effort: "low" as const, maxTokens: 2000, rulesChars: 1500 },
  final: { effort: "high" as const, maxTokens: 8000, rulesChars: 6000 },
} as const;

export interface MarketText {
  venue: "kalshi" | "polyus";
  marketId: string;
  title: string;
  subtitle: string | null;
  rulesPrimary: string | null;
  rulesSecondary: string | null;
  settlementSources: { name: string; url: string | null }[] | null;
  openTime: string | null;
  closeTime: string | null;
  expectedResolveTime: string | null;
  latestResolveTime: string | null;
}

const clip = (s: string | null, n: number) => {
  const t = (s ?? "").trim();
  return t.length > n ? `${t.slice(0, n)} [cut]` : t;
};
const or = (s: string | null | undefined, alt = "not given") => (s && String(s).trim() ? String(s) : alt);

export function triageUserText(polyus: MarketText, kalshi: MarketText[]): string {
  const n = AI_CALL_RULES.triage.rulesChars;
  const lines = [
    "POLYMARKET US MARKET",
    `Title: ${polyus.title}`,
    `Detail: ${or(polyus.subtitle)}`,
    `Closes: ${or(polyus.closeTime)}`,
    `Rules (start): ${or(clip(polyus.rulesPrimary, n))}`,
    "",
    "KALSHI CANDIDATES",
  ];
  kalshi.forEach((k, i) => {
    lines.push(
      `[${i + 1}] Title: ${k.title}`,
      `    Detail: ${or(k.subtitle)}`,
      `    Closes: ${or(k.closeTime)}`,
      `    Rules (start): ${or(clip(k.rulesPrimary, n))}`,
    );
  });
  return lines.join("\n");
}

function fullBlock(label: string, m: MarketText): string {
  const n = AI_CALL_RULES.final.rulesChars;
  const sources = m.settlementSources?.length
    ? m.settlementSources.map((s) => (s.url ? `${s.name} (${s.url})` : s.name)).join("; ")
    : "not listed separately (see the rules text)";
  return [
    `${label}`,
    `Market id: ${m.marketId}`,
    `Title: ${m.title}`,
    `Detail: ${or(m.subtitle)}`,
    `Opens: ${or(m.openTime)}`,
    `Closes: ${or(m.closeTime)}`,
    `Expected resolution: ${or(m.expectedResolveTime)}`,
    `Latest possible resolution: ${or(m.latestResolveTime)}`,
    `Settlement sources: ${sources}`,
    "Resolution rules (verbatim):",
    or(clip(m.rulesPrimary, n), "The exchange gave no rules text."),
    m.rulesSecondary?.trim() ? `Further rules (verbatim):\n${clip(m.rulesSecondary, n)}` : "",
  ]
    .filter((l) => l !== "")
    .join("\n");
}

export function finalUserText(kalshi: MarketText, polyus: MarketText): string {
  return `${fullBlock("KALSHI MARKET", kalshi)}\n\n${fullBlock("POLYMARKET US MARKET", polyus)}`;
}

export interface PairVerdict {
  verdict: "match" | "near_miss" | "different";
  polarity: "same" | "inverted" | null;
  /** Set when the code gate overruled the model's own verdict. */
  gateNote: string | null;
}

/**
 * The gate: a match needs all three checks passed and a clear polarity,
 * whatever verdict word the model chose.
 */
export function gateFinal(a: FinalAnswer): PairVerdict {
  const allPass = a.same_outcome && a.same_source_and_rules && a.same_deadline;
  const polarity = a.polarity === "unclear" ? null : a.polarity;
  if (a.verdict === "match") {
    if (allPass && polarity) return { verdict: "match", polarity, gateNote: null };
    return {
      verdict: "near_miss",
      polarity: null,
      gateNote: "The model said match, but not every check passed or the polarity was unclear, so it is kept as a near-miss.",
    };
  }
  return { verdict: a.verdict, polarity: null, gateNote: null };
}
