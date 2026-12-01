import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { colIndex, excelDay, openXlsx } from "@/lib/xlsx";
import { gdpNowErrorsByDays, parseGdpNowHistory, parseMpt, parseNyFed } from "@/sources/fedfiles";

const fx = (f: string) => openXlsx(readFileSync(`${__dirname}/fixtures/${f}`));

describe("reading .xlsx files", () => {
  it("turns column letters and Excel day numbers into plain values", () => {
    expect(colIndex("A")).toBe(0);
    expect(colIndex("AB")).toBe(27);
    expect(excelDay(46295)).toBe("2026-09-30");
    expect(excelDay(45098)).toBe("2023-06-21");
  });
});

describe("Atlanta Fed GDPNow track record (real file, trimmed)", () => {
  const h = parseGdpNowHistory(fx("atlantafed-gdpnow-history.xlsx"));

  it("reads each quarter's advance estimate and every GDPNow update", () => {
    expect(h.quarters.length).toBeGreaterThan(40);
    const q3 = h.quarters.find((q) => q.quarter === "2026Q3")!;
    expect(q3.release).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(q3.advance).toBeCloseTo(3.3696, 3);
    expect(q3.finalForecast).toBeCloseTo(3.2721, 3);
    expect(h.updates.length).toBeGreaterThan(1500);
    expect(h.updates.every((u, i) => i === 0 || h.updates[i - 1]!.day <= u.day)).toBe(true);
  });

  it("measures GDPNow's misses at each distance from the release, using only quarters already released", () => {
    const errs = gdpNowErrorsByDays(h, "2026-12-01", 30);
    expect(errs["1"]!.length).toBeGreaterThan(40);
    expect(errs["30"]!.length).toBeGreaterThan(30);
    // The day before release, GDPNow's misses should match its own published final-forecast errors.
    const published = h.quarters.filter((q) => q.finalForecast !== null && q.release < "2026-12-01").map((q) => Math.round((q.advance - q.finalForecast!) * 100) / 100);
    const spread = (xs: number[]) => Math.sqrt(xs.reduce((s, x) => s + x * x, 0) / xs.length);
    expect(Math.abs(spread(errs["1"]!) - spread(published))).toBeLessThan(0.25);
    // Further out the misses are wider.
    expect(spread(errs["30"]!)).toBeGreaterThan(spread(errs["1"]!));
    // Nothing from a quarter released on or after the as-of day.
    expect(gdpNowErrorsByDays(h, "2015-01-01", 5)["1"]!.length).toBeLessThan(5);
  });
});

describe("New York Fed Staff Nowcast (real file)", () => {
  it("gives the latest nowcast for each quarter", () => {
    const n = parseNyFed(fx("nyfed-nowcast.xlsx"));
    const q4 = n.find((x) => x.quarter === "2026Q4")!;
    expect(q4).toEqual({ day: "2026-11-27", quarter: "2026Q4", value: 2.99 });
  });
});

describe("Atlanta Fed Market Probability Tracker (real file, trimmed)", () => {
  it("reads the latest day's windows with their range probabilities", () => {
    const w = parseMpt(fx("atlantafed-mpt.xlsx").rows("DATA"));
    expect(w.length).toBeGreaterThan(0);
    expect(w.every((x) => x.date === "2026-11-30")).toBe(true);
    const total = Object.values(w[w.length - 1]!.probabilities).reduce((a, b) => a + b, 0);
    expect(total).toBeGreaterThan(0);
  });
});
