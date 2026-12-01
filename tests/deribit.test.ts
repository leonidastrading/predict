import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { impliedAbove, impliedRange, parseInstrument, parseSummary, type DeribitOption } from "@/sources/deribit";
import { rangeOf, settlementIndex } from "@/jobs/options";

const NOW = Date.UTC(2026, 11, 1, 12);
const E1 = Date.UTC(2026, 11, 2, 8);
const E2 = Date.UTC(2026, 11, 4, 8);
const flat = (expiry: number, iv: number, forward: number): DeribitOption[] =>
  [50000, 55000, 60000, 65000, 70000].flatMap((strike) => [
    { expiry, strike, isCall: true, iv, forward },
    { expiry, strike, isCall: false, iv, forward },
  ]);

describe("Deribit options-implied odds", () => {
  it("reads instrument names (expiry 08:00 UTC) and the real reply", () => {
    expect(parseInstrument("BTC-26MAR27-40000-C")).toEqual({ expiry: Date.UTC(2027, 2, 26, 8), strike: 40000, isCall: true });
    expect(parseInstrument("BTC-5DEC26-61000-P")!.isCall).toBe(false);
    const all = parseSummary(JSON.parse(readFileSync(`${__dirname}/fixtures/deribit-btc.json`, "utf8")));
    expect(all.length).toBeGreaterThan(100);
    expect(all.every((o) => o.iv > 0 && o.iv < 5)).toBe(true);
  });

  it("gives the lognormal chance above a strike, falling as the strike rises", () => {
    const book = [...flat(E1, 0.6, 60000), ...flat(E2, 0.6, 60000)];
    const at = Date.UTC(2026, 11, 3, 22); // between the two expiries
    const atm = impliedAbove(book, 60000, at, NOW)!;
    const sd = 0.6 * Math.sqrt(atm.years);
    expect(atm.p).toBeLessThan(0.5);
    expect(atm.p).toBeGreaterThan(0.5 - sd); // just under a half, by half the variance
    expect(impliedAbove(book, 65000, at, NOW)!.p).toBeLessThan(atm.p);
    expect(atm.expiries).toEqual(["2026-12-02", "2026-12-04"]);
    const r = impliedRange(book, 55000, 65000, at, NOW)!;
    expect(r.p).toBeCloseTo(impliedAbove(book, 55000, at, NOW)!.p - impliedAbove(book, 65000, at, NOW)!.p, 10);
    expect(impliedAbove(book, 60000, Date.UTC(2026, 11, 10), NOW)).toBeNull(); // no expiry covers it
  });

  it("reads the settlement index and range from the market's own rules and fields", () => {
    expect(settlementIndex("If the simple average of the sixty seconds of CF Benchmarks' Bitcoin Real-Time Index (BRTI) before 5 PM EST is above 61249.99")).toBe("CF Benchmarks BRTI");
    expect(settlementIndex("Coinbase price")).toBeNull();
    expect(rangeOf("greater", 61249.99, null)).toEqual({ lo: 61249.99, hi: null });
    expect(rangeOf("between", 60000, 60499.99)).toEqual({ lo: 60000, hi: 60499.99 });
    expect(rangeOf("custom", 1, 2)).toBeNull();
  });
});
