// RULES: when one careful check may stand for a sibling pair.
//
// Both venues list many markets under one question: every rung of a price
// ladder, every candidate of a list. Their rules are written from a template,
// so they read the same apart from the outcome named. Asking the AI about each
// rung separately costs money and can give two answers to the same wording.
// So a pair may take the decision the AI made for a sibling pair, but only
// when code can show the wording is the same. No judgement is involved here:
// if any test below fails, the pair goes to the AI as before.

export const FAMILY_RULES = {
  reuse:
    "A pair takes the decision of an AI-checked pair when both pairs join the same two events, each venue's two markets read word for word the same once the outcome named is blanked out, their times and settlement sources are identical, and the outcome reads the same on both venues in both pairs.",
  /** Rules that mention when the market opened make the opening time part of the question. */
  openTimeMatters: "issu|launch|listed|listing|opened|opens",
  /** Decisions made by an earlier version of the careful-check prompt are not reused or acted on. */
  onlyCurrentPrompt: true,
} as const;

export interface FamilyMarket {
  marketId: string;
  /** What groups the venue's markets: Kalshi's event ticker, Polymarket US's question. */
  family: string | null;
  /** The outcome this market is for: Kalshi's sub-title, Polymarket US's outcome title. */
  label: string | null;
  /** Title, sub-title and both rules texts, as listed. */
  texts: string[];
  openTime: string | null;
  /** Close and resolution times and settlement sources: must be identical between siblings. */
  fixed: string;
}

const NUMBER = /-?\d[\d,]*(?:\.\d+)?/g;

/** "3.4400" and "3,44" style spellings of one number -> one spelling. */
function canonNumber(n: string): string {
  let x = n.replace(/,/g, "");
  if (x.includes(".")) x = x.replace(/0+$/, "").replace(/\.$/, "");
  return x === "-0" ? "0" : x;
}

export function labelNumbers(label: string): string[] {
  return [...new Set((label.match(NUMBER) ?? []).map(canonNumber))];
}

/** A label reduced to what it says: case, currency and percent signs and number spelling ignored. */
export function normaliseLabel(label: string | null): string {
  if (!label) return "";
  return label
    .toLowerCase()
    .replace(NUMBER, (m) => canonNumber(m))
    .replace(/[$%°*]/g, "")
    .replace(/[^a-z0-9.\- ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Blank out every appearance of a label, and of each number in it however it is spelled. */
export function maskWith(text: string, label: string | null): string {
  let t = text;
  const l = (label ?? "").trim();
  if (l) t = t.replace(new RegExp(escapeRe(l), "gi"), "§");
  for (const c of labelNumbers(l).sort((a, b) => b.length - a.length)) {
    const neg = c.startsWith("-");
    const [int = "", frac = ""] = (neg ? c.slice(1) : c).split(".");
    // Thousands separators are optional; so are trailing zeros after the decimals.
    const intRe = int.replace(/(\d)(?=(\d{3})+$)/g, "$1,?");
    const fracRe = frac ? `\\.${frac}0*` : "(?:\\.0+)?";
    t = t.replace(new RegExp(`(?<![\\d.])${neg ? "-" : ""}\\$?${intRe}${fracRe}(?!\\d)`, "g"), "§");
  }
  return t.replace(/\s+/g, " ").trim();
}

/**
 * True when two markets of one venue read word for word the same once both
 * outcomes are blanked out of both texts. Blanking both labels in both texts
 * keeps a stray digit elsewhere in the rules (the 3 in "U-3") from looking
 * like a difference, without hiding any wording that is not an outcome.
 */
export function sameWording(a: FamilyMarket, b: FamilyMarket): boolean {
  if (!a.family || a.family !== b.family) return false;
  if (!a.label || !b.label) return false;
  if (a.fixed !== b.fixed) return false;
  if (a.texts.length !== b.texts.length) return false;
  for (let i = 0; i < a.texts.length; i++) {
    const x = maskWith(maskWith(a.texts[i] ?? "", a.label), b.label);
    const y = maskWith(maskWith(b.texts[i] ?? "", b.label), a.label);
    if (x !== y) return false;
  }
  const opens = new RegExp(FAMILY_RULES.openTimeMatters, "i");
  if (a.openTime !== b.openTime && [...a.texts, ...b.texts].some((t) => opens.test(t))) return false;
  return true;
}

/** True when the outcome named reads the same on the two venues. */
export function labelsAgree(kalshi: FamilyMarket, polyus: FamilyMarket): boolean {
  const k = normaliseLabel(kalshi.label);
  return k !== "" && k === normaliseLabel(polyus.label);
}

export interface FamilyPair {
  kalshi: FamilyMarket;
  polyus: FamilyMarket;
}

/** May `child` take the decision the AI made for `parent`? */
export function canInherit(parent: FamilyPair, child: FamilyPair): boolean {
  if (parent.kalshi.marketId === child.kalshi.marketId && parent.polyus.marketId === child.polyus.marketId) return false;
  return (
    labelsAgree(parent.kalshi, parent.polyus) &&
    labelsAgree(child.kalshi, child.polyus) &&
    sameWording(parent.kalshi, child.kalshi) &&
    sameWording(parent.polyus, child.polyus)
  );
}
