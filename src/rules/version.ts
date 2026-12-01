// RULES VERSION: a fingerprint of everything that shapes a call. It is stamped
// on every call and every pair decision from day one. Until the rules are
// frozen, every call is a trial. Changing a rule (a constant, a gate, a prompt
// or the shape of its answer, the fee or fill model) changes this value, so
// calls made under different rules can always be told apart.
//
// This module imports every rule on purpose: the fingerprint must be the same
// no matter which page or job computes it.

import { contentHash } from "@/lib/hash";
import { BASE_DESKS, BASE_RULES } from "@/desks/base/rules";
import { DATA_RULES, FAMILY_DESK, INDICATORS, KALSHI_SERIES, PERCENTILE_Z, POLYUS_SLUGS } from "@/desks/data/rules";
import { WEATHER_RULES } from "@/desks/data/weatherRules";
import { CANDIDATE_RULES } from "@/desks/gap/candidates";
import { FAMILY_RULES } from "@/desks/gap/family";
import { AI_CALL_RULES, PROMPT_FINGERPRINTS } from "@/desks/gap/prompts";
import { PAIR_RULES } from "@/desks/gap/rules";
import { NEWS_AI_RULES, NEWS_PROMPT_FINGERPRINTS } from "@/desks/news/prompts";
import { NEWS_FEEDS, NEWS_RULES } from "@/desks/news/rules";
import { KALSHI_FEE_RULES, POLYUS_FEE_RULES } from "@/rules/fees";
import { FILL_RULES } from "@/rules/fill";
import { GAP_RULES } from "@/rules/gap";
import { MEASURE_RULES } from "@/rules/measures";
import { SCORING_RULES } from "@/rules/scoring";

/** Bump when the shape of a logged call changes. */
export const CALL_SCHEMA_VERSION = 1;

export function rulesManifest() {
  return {
    callSchema: CALL_SCHEMA_VERSION,
    fees: { kalshi: KALSHI_FEE_RULES, polyus: POLYUS_FEE_RULES },
    fill: FILL_RULES,
    scoring: SCORING_RULES,
    /** Hit rate, calibration, closing line, halves, luck test: how calls are judged, never how they are made. */
    measures: MEASURE_RULES,
    desks: {
      gap: {
        arithmetic: GAP_RULES,
        candidates: CANDIDATE_RULES,
        queue: PAIR_RULES,
        families: FAMILY_RULES,
        aiCalls: AI_CALL_RULES,
      },
      data: {
        gates: DATA_RULES,
        desks: FAMILY_DESK,
        indicators: INDICATORS,
        kalshiSeries: KALSHI_SERIES,
        polyusMarkets: POLYUS_SLUGS,
        percentilePoints: PERCENTILE_Z,
        /**
         * Bump when the arithmetic in desks/data/model.ts or the reading of terms in desks/data/terms.ts changes.
         * 2: GDP from GDPNow's own track record (Atlanta Fed workbook) with the NY Fed Staff Nowcast as a cross-check.
         */
        method: 2,
      },
      /**
       * Bump "method" when the reading of weather terms or forecasts changes (desks/data/weather.ts, sources/nws.ts).
       * 2: the Open-Meteo ensemble (share of members in the range) averaged with the NWS forecast's track record.
       */
      weather: { rules: WEATHER_RULES, method: 2 },
      baselines: { rules: BASE_RULES, desks: BASE_DESKS, method: 1 },
      /**
       * Bump "method" when the matching or the reading-to-call steps in desks/news change.
       * 2: the same headline from two feeds is shown to the careful reading once.
       */
      news: { rules: NEWS_RULES, feeds: NEWS_FEEDS, aiCalls: NEWS_AI_RULES, method: 2 },
    },
    /** Prompt id -> fingerprint of its text and answer shape. */
    prompts: { ...PROMPT_FINGERPRINTS, ...NEWS_PROMPT_FINGERPRINTS },
  };
}

export type RulesManifest = ReturnType<typeof rulesManifest>;

export function rulesVersion(): string {
  return contentHash(rulesManifest()).slice(0, 16);
}

/** The rules are not frozen yet: every call made now is a trial. */
export const RULES_FROZEN = false;

/** Things that must be true before the rules may be frozen. */
export function freezeBlockers(): string[] {
  const out: string[] = [];
  if (!KALSHI_FEE_RULES.rateConfirmed) {
    out.push("Kalshi's fee rate has not been confirmed against Kalshi's fee schedule.");
  }
  return out;
}
