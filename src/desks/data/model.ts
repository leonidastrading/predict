// RULES (arithmetic) for the data and forecasts desk: how a public forecast
// becomes a probability that a market resolves YES. Three plain methods, one
// per kind of source. Each takes only the forecast as it was read; none can
// see the figure being forecast.

import { DATA_RULES, GDPNOW_RMSE, PERCENTILE_Z } from "@/desks/data/rules";

/** YES means the published figure lies in [lo, hi], both ends included; null means no bound. */
export interface Range {
  lo: number | null;
  hi: number | null;
}

const idx = (x: number, step: number) => Math.round(x / step);

export function clipProb(p: number): number {
  return Math.min(DATA_RULES.probCeil, Math.max(DATA_RULES.probFloor, p));
}

/** Standard normal cumulative distribution (Abramowitz and Stegun 7.1.26; error below 1.5e-7). */
export function normalCdf(z: number): number {
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const erf = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return z >= 0 ? 0.5 * (1 + erf) : 0.5 * (1 - erf);
}

/**
 * Track-record method (inflation). Add each past miss of the nowcast to
 * today's nowcast, round as the agency does, and count how often the result
 * lands in the range. One is added to the count and two to the total, so a
 * short record never gives 0% or 100%.
 */
export function probFromTrackRecord(value: number, errors: number[], range: Range, step: number = DATA_RULES.step): { p: number; hits: number; n: number } {
  const lo = range.lo === null ? -Infinity : idx(range.lo, step);
  const hi = range.hi === null ? Infinity : idx(range.hi, step);
  let hits = 0;
  for (const e of errors) {
    const published = idx(value + e, step);
    if (published >= lo && published <= hi) hits += 1;
  }
  return { p: clipProb((hits + 1) / (errors.length + 2)), hits, n: errors.length };
}

/**
 * Percentile method (unemployment). The source publishes percentiles of its
 * forecast. Between two published percentiles the bell curve is read off in a
 * straight line; beyond the outer ones the nearest stretch is carried on.
 */
export function cdfFromPercentiles(quantiles: Record<number, number>, x: number): number {
  const pts = Object.keys(quantiles)
    .map(Number)
    .sort((a, b) => a - b)
    .map((p) => {
      const z = PERCENTILE_Z[p];
      if (z === undefined) throw new Error(`no bell-curve point on file for percentile ${p}`);
      return { x: quantiles[p]!, z };
    });
  if (pts.length < 2) throw new Error("need at least two percentiles");
  let i = 0;
  while (i < pts.length - 2 && x > pts[i + 1]!.x) i += 1;
  const a = pts[i]!;
  const b = pts[i + 1]!;
  return normalCdf(a.z + ((x - a.x) / (b.x - a.x)) * (b.z - a.z));
}

/** Probability that the rounded published figure lies in the range, from a cumulative curve of the unrounded one. */
function probFromCdf(cdf: (x: number) => number, range: Range, step: number): number {
  const upper = range.hi === null ? 1 : cdf(range.hi + step / 2);
  const lower = range.lo === null ? 0 : cdf(range.lo - step / 2);
  return clipProb(Math.max(0, upper - lower));
}

export function probFromPercentiles(quantiles: Record<number, number>, range: Range, step: number = DATA_RULES.step): number {
  return probFromCdf((x) => cdfFromPercentiles(quantiles, x), range, step);
}

/** GDPNow's published error at this many days before the release; null outside the published table. */
export function gdpNowRmse(daysBefore: number): number | null {
  const t = GDPNOW_RMSE;
  if (daysBefore < t[0]![0] || daysBefore > t[t.length - 1]![0]) return null;
  for (let i = 1; i < t.length; i++) {
    const [d0, r0] = t[i - 1]!;
    const [d1, r1] = t[i]!;
    if (daysBefore <= d1) return r0 + ((daysBefore - d0) / (d1 - d0)) * (r1 - r0);
  }
  return null;
}

/** Published-error method (GDP): a bell curve centred on the nowcast, as wide as the source's own published error. */
export function probFromError(mean: number, sd: number, range: Range, step: number = DATA_RULES.step): number {
  return probFromCdf((x) => normalCdf((x - mean) / sd), range, step);
}
