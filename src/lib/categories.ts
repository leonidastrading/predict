import type { MiPolicy } from "@/lib/settings";

// One shared category list so both venues can be filtered and compared.
export const CATEGORIES = [
  "economics",
  "rates",
  "inflation",
  "jobs",
  "weather",
  "politics",
  "culture",
  "companies",
  "finance",
  "crypto",
  "science",
  "health",
  "world",
  "sports",
  "other",
] as const;
export type Category = (typeof CATEGORIES)[number];

const KALSHI: Record<string, Category> = {
  sports: "sports",
  elections: "politics",
  politics: "politics",
  entertainment: "culture",
  culture: "culture",
  mentions: "culture",
  social: "culture",
  financials: "finance",
  commodities: "finance",
  economics: "economics",
  "climate and weather": "weather",
  "science and technology": "science",
  crypto: "crypto",
  companies: "companies",
  business: "companies",
  world: "world",
  health: "health",
};

const POLYUS: Record<string, Category> = {
  sports: "sports",
  politics: "politics",
  elections: "politics",
  culture: "culture",
  entertainment: "culture",
  finance: "finance",
  economics: "economics",
  economy: "economics",
  crypto: "crypto",
  weather: "weather",
  climate: "weather",
  science: "science",
  tech: "science",
  technology: "science",
  companies: "companies",
  business: "companies",
  world: "world",
  geopolitics: "world",
  health: "health",
};

// Finer economic buckets by keyword, so the data desk can find CPI, jobs, rates.
const ECON_KEYWORDS: [RegExp, Category][] = [
  [/\b(cpi|inflation|pce)\b/i, "inflation"],
  [/\b(payrolls?|jobs report|unemployment|jobless)\b/i, "jobs"],
  [/\b(fed funds|fomc|rate (cut|hike)|interest rates?|federal reserve)\b/i, "rates"],
];

export function normaliseCategory(
  venue: "kalshi" | "polyus",
  venueCategory: string | null | undefined,
  title = "",
): Category {
  const key = (venueCategory ?? "").trim().toLowerCase();
  const base = (venue === "kalshi" ? KALSHI : POLYUS)[key] ?? "other";
  if (base === "economics" || base === "finance" || base === "other") {
    for (const [re, cat] of ECON_KEYWORDS) if (re.test(title)) return cat;
  }
  return base;
}

/** Tradable in Michigan: decided by the owner's configurable policy, not hard-coded. */
export function tradableInMI(category: Category, policy: MiPolicy): boolean {
  return !policy.blockedCategories.map((c) => c.toLowerCase()).includes(category);
}

export function miPolicyTag(policy: MiPolicy): string {
  return `blocked=${[...policy.blockedCategories].sort().join("|")};reviewed=${policy.reviewedOn}`;
}
