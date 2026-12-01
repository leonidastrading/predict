import { getJson, type GetOptions } from "@/lib/http";

// Deribit public options data, no key: public/get_book_summary_by_currency
// (kind=option) gives every listed option with instrument_name
// "BTC-26MAR27-40000-C", mark_iv (percent) and underlying_price (the future
// for that expiry). Deribit options expire at 08:00 UTC on the named day.
// The chance that the price ends above a strike is read off the volatility
// smile with the usual lognormal formula (N(d2), no interest: Deribit's own
// interest_rate is 0). It is a market-implied, risk-neutral probability.

export const DERIBIT_SUMMARY = "https://www.deribit.com/api/v2/public/get_book_summary_by_currency";

export interface DeribitOption {
  expiry: number;
  strike: number;
  isCall: boolean;
  iv: number;
  forward: number;
}

const MON = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];

export function parseInstrument(name: string): { expiry: number; strike: number; isCall: boolean } | null {
  const m = /^[A-Z]+-(\d{1,2})([A-Z]{3})(\d{2})-(\d+(?:d\d+)?)-([CP])$/.exec(name);
  if (!m) return null;
  const mon = MON.indexOf(m[2]!);
  if (mon < 0) return null;
  return { expiry: Date.UTC(2000 + Number(m[3]), mon, Number(m[1]), 8), strike: Number(m[4]!.replace("d", ".")), isCall: m[5] === "C" };
}

export function parseSummary(j: { result?: { instrument_name?: string; mark_iv?: number; underlying_price?: number }[] }): DeribitOption[] {
  const out: DeribitOption[] = [];
  for (const r of j.result ?? []) {
    const p = parseInstrument(r.instrument_name ?? "");
    if (!p || typeof r.mark_iv !== "number" || !(r.mark_iv > 0) || typeof r.underlying_price !== "number") continue;
    out.push({ ...p, iv: r.mark_iv / 100, forward: r.underlying_price });
  }
  return out;
}

export async function fetchDeribitOptions(currency: "BTC" | "ETH", opts: GetOptions): Promise<DeribitOption[]> {
  return parseSummary(await getJson(`${DERIBIT_SUMMARY}?currency=${currency}&kind=option`, opts));
}

function normalCdf(x: number): number {
  // Abramowitz and Stegun 26.2.17
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const d = 0.3989422804014327 * Math.exp((-x * x) / 2);
  const p = d * t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return x > 0 ? 1 - p : p;
}

/** Volatility at a strike for one expiry: the out-of-the-money side, straight-line between listed strikes, flat beyond. */
function ivAt(options: DeribitOption[], strike: number): { iv: number; forward: number } | null {
  if (options.length === 0) return null;
  const forward = options[0]!.forward;
  const side = options.filter((o) => (o.strike >= forward ? o.isCall : !o.isCall)).sort((a, b) => a.strike - b.strike);
  const pts = side.length >= 2 ? side : [...options].sort((a, b) => a.strike - b.strike);
  if (strike <= pts[0]!.strike) return { iv: pts[0]!.iv, forward };
  if (strike >= pts[pts.length - 1]!.strike) return { iv: pts[pts.length - 1]!.iv, forward };
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]!;
    const b = pts[i]!;
    if (strike <= b.strike) {
      const w = (strike - a.strike) / (b.strike - a.strike || 1);
      return { iv: a.iv + w * (b.iv - a.iv), forward };
    }
  }
  return null;
}

export interface Implied {
  p: number;
  iv: number;
  forward: number;
  years: number;
  expiries: string[];
}

/**
 * Risk-neutral chance the price is above `strike` at `at`. The variance is
 * read at the two expiries around `at` and interpolated in time (before the
 * first expiry, the first one's volatility is used for the shorter time).
 */
export function impliedAbove(all: DeribitOption[], strike: number, at: number, now: number): Implied | null {
  if (at <= now) return null;
  const expiries = [...new Set(all.map((o) => o.expiry))].sort((a, b) => a - b);
  const after = expiries.find((e) => e >= at);
  if (after === undefined) return null;
  const before = [...expiries].reverse().find((e) => e < at && e > now);
  const year = 365 * 86_400_000;
  const T = (at - now) / year;
  const b = ivAt(all.filter((o) => o.expiry === after), strike);
  if (!b) return null;
  let variance: number;
  let forward = b.forward;
  let iv = b.iv;
  const used = [new Date(after).toISOString().slice(0, 10)];
  if (before !== undefined) {
    const a = ivAt(all.filter((o) => o.expiry === before), strike);
    if (a) {
      const ta = (before - now) / year;
      const tb = (after - now) / year;
      const va = a.iv * a.iv * ta;
      const vb = b.iv * b.iv * tb;
      const w = (T - ta) / (tb - ta);
      variance = va + w * (vb - va);
      forward = a.forward + w * (b.forward - a.forward);
      iv = Math.sqrt(variance / T);
      used.unshift(new Date(before).toISOString().slice(0, 10));
    } else variance = b.iv * b.iv * T;
  } else variance = b.iv * b.iv * T;
  const sd = Math.sqrt(variance);
  const d2 = (Math.log(forward / strike) - variance / 2) / sd;
  return { p: normalCdf(d2), iv, forward, years: T, expiries: used };
}

/** Risk-neutral chance of a range: above lo and not above hi (either may be open). */
export function impliedRange(all: DeribitOption[], lo: number | null, hi: number | null, at: number, now: number): Implied | null {
  const a = lo === null ? null : impliedAbove(all, lo, at, now);
  const b = hi === null ? null : impliedAbove(all, hi, at, now);
  if ((lo !== null && !a) || (hi !== null && !b)) return null;
  const base = (a ?? b)!;
  const p = (a ? a.p : 1) - (b ? b.p : 0);
  return { ...base, p: Math.min(1, Math.max(0, p)) };
}
