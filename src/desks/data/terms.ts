// RULES: reading a market's terms for the data and forecasts desk.
// Which published figure settles the market, for which month or quarter, what
// values make it YES, and when the figure is due. Everything is read from the
// venue's own structured fields and rules text with strict patterns. When a
// field does not match the expected pattern the market is skipped with the
// reason; nothing is guessed.

import { DATA_RULES, INDICATORS, KALSHI_SERIES, POLYUS_SLUGS, type Family, type Indicator } from "@/desks/data/rules";
import type { Range } from "@/desks/data/model";
import { etDay } from "@/lib/time";

export interface TermsMarket {
  venue: "kalshi" | "polyus";
  marketId: string;
  seriesId: string | null;
  title: string;
  subtitle: string | null;
  rulesPrimary: string | null;
  closeTime: Date | null;
  /** The venue's own structured fields, as stored with the catalogue. */
  raw: Record<string, unknown>;
}

export interface MarketTerms {
  indicator: Indicator;
  family: Family;
  /** "2026-11" or "2026Q4". */
  period: string;
  /** Forecasts and outcomes are filed under this name. */
  subject: string;
  /** YES when the published figure is in this range (ends included). */
  range: Range;
  /** The scheduled release day, Eastern Time (YYYY-MM-DD). */
  releaseDay: string;
  /** The range in plain words, for the reasons text. */
  needs: string;
}

export type TermsResult = { ok: true; terms: MarketTerms } | { ok: false; skip: string };

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const MONTH_RE = new RegExp(
  `\\b(${MONTHS.map((m) => `${m}|${m.slice(0, 3)}`).join("|")})\\.?\\s+(20\\d\\d)\\b`,
  "gi",
);

/** Every "Month YYYY" in a text, as "YYYY-MM". "December 10, 2026" (a day, not a month) is not one. */
export function monthsNamed(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(MONTH_RE)) {
    const i = MONTHS.findIndex((x) => x.startsWith(m[1]!.toLowerCase().slice(0, 3)));
    out.add(`${m[2]}-${String(i + 1).padStart(2, "0")}`);
  }
  return [...out];
}

export function quartersNamed(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/\bQ([1-4])\s+(20\d\d)\b/g)) out.add(`${m[2]}Q${m[1]}`);
  return [...out];
}

/** The one period the rules name; the title is used only when the rules name none. */
function periodOf(m: TermsMarket, kind: "month" | "quarter"): string | null {
  const find = kind === "month" ? monthsNamed : quartersNamed;
  for (const text of [m.rulesPrimary ?? "", m.title]) {
    const found = find(text);
    if (found.length === 1) return found[0]!;
    if (found.length > 1) return null; // more than one period named: not safe to pick
  }
  return null;
}

const tenth = (x: number) => Math.round(x * 10) / 10;
const pctText = (x: number) => `${x.toFixed(1)}%`;

function rangeFromLabel(label: string): { range: Range; needs: string } | null {
  const above = /^Above (-?\d+(?:\.\d+)?)%$/.exec(label);
  if (above) {
    // "Above 0.2%" on a figure published to one decimal means 0.3% or more.
    const lo = tenth(Number(above[1]) + DATA_RULES.step);
    return { range: { lo, hi: null }, needs: `${pctText(lo)} or higher` };
  }
  const exactly = /^Exactly (-?\d+(?:\.\d+)?)%$/.exec(label);
  if (exactly) {
    const x = tenth(Number(exactly[1]));
    return { range: { lo: x, hi: x }, needs: `exactly ${pctText(x)}` };
  }
  return null;
}

const near = (a: number, b: number) => Math.abs(a - b) < 1e-9;

function kalshiRange(m: TermsMarket): { range: Range; needs: string } | { skip: string } {
  const mk = (m.raw.market ?? {}) as { strike_type?: unknown; floor_strike?: unknown; cap_strike?: unknown };
  const label = (m.subtitle ?? "").trim();
  const parsed = rangeFromLabel(label);
  if (!parsed) return { skip: `the outcome label "${label}" is not one this desk reads` };
  const floor = typeof mk.floor_strike === "number" ? mk.floor_strike : null;
  const cap = typeof mk.cap_strike === "number" ? mk.cap_strike : null;
  // The label must agree with the venue's structured strike wherever one is given.
  if (mk.strike_type === "greater") {
    if (parsed.range.hi !== null || floor === null || !near(tenth(floor + DATA_RULES.step), parsed.range.lo!)) {
      return { skip: "the label and the venue's strike do not agree" };
    }
  } else if (mk.strike_type === "between") {
    if (floor === null || cap === null || !near(floor, parsed.range.lo ?? NaN) || !near(cap, parsed.range.hi ?? NaN)) {
      return { skip: "the label and the venue's strike do not agree" };
    }
  } else if (mk.strike_type === "custom") {
    if (parsed.range.lo === null || parsed.range.hi === null) return { skip: "a custom strike that is not an exact value" };
  } else {
    return { skip: `strike type "${String(mk.strike_type)}" is not one this desk reads` };
  }
  return parsed;
}

function polyusRange(m: TermsMarket): { range: Range; needs: string } | { skip: string } {
  const label = typeof m.raw.title === "string" ? m.raw.title.trim() : "";
  const parsed = rangeFromLabel(label);
  if (!parsed || parsed.range.hi !== null) return { skip: `the outcome label "${label}" is not one this desk reads` };
  return parsed;
}

/** Null when the market is not one the desk reads at all. */
export function termsFor(m: TermsMarket): TermsResult | null {
  let indicator: Indicator | null = null;
  let releaseDay: string | null = null;
  if (m.venue === "kalshi") {
    indicator = (m.seriesId && KALSHI_SERIES[m.seriesId]) || null;
    // Kalshi closes these markets a minute or so before the figure is published.
    releaseDay = m.closeTime ? etDay(m.closeTime) : null;
  } else {
    for (const s of POLYUS_SLUGS) {
      const hit = new RegExp(s.pattern).exec(m.marketId);
      if (hit) {
        indicator = s.indicator;
        releaseDay = hit[1] ?? null;
        break;
      }
    }
  }
  if (!indicator) return null;
  const spec = INDICATORS[indicator];
  if (!releaseDay || Number.isNaN(Date.parse(`${releaseDay}T00:00:00Z`))) return { ok: false, skip: "no scheduled release day" };
  const period = periodOf(m, spec.period);
  if (!period) return { ok: false, skip: "the rules do not name exactly one month or quarter" };
  const r = m.venue === "kalshi" ? kalshiRange(m) : polyusRange(m);
  if ("skip" in r) return { ok: false, skip: r.skip };
  // The release must come after the period it reports on, and not absurdly long after.
  const periodEnd = spec.period === "month" ? `${period}-28` : `${period.slice(0, 4)}-${String(Number(period.slice(5)) * 3).padStart(2, "0")}-28`;
  const gap = (Date.parse(`${releaseDay}T00:00:00Z`) - Date.parse(`${periodEnd}T00:00:00Z`)) / 86_400_000;
  if (!(gap > 0 && gap < 120)) return { ok: false, skip: "the release day does not fit the period named" };
  return {
    ok: true,
    terms: { indicator, family: spec.family, period, subject: `${indicator}:${period}`, range: r.range, releaseDay, needs: r.needs },
  };
}
