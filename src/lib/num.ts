/** Parse a venue decimal string ("0.4200", "13.00") into a number, or null. */
export function num(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

/** Round to 4 decimals (prices are stored to 1/100 of a cent). */
export function r4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

/** Plain percentage for the UI: 0.4231 -> "42%". */
export function pct(p: number | null | undefined, digits = 0): string {
  if (p === null || p === undefined || !Number.isFinite(p)) return "not known";
  return `${(p * 100).toFixed(digits)}%`;
}

/** Dollars for the UI: 0.42 -> "$0.42". */
export function usd(n: number | null | undefined, digits = 2): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "not known";
  const s = Math.abs(n).toFixed(digits);
  return `${n < 0 ? "-" : ""}$${s}`;
}
