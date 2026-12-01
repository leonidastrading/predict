import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseGistemp, parseNhc, parseNoaaGlobal, parseNyFedRates, parsePmms, parseTreasuryYields, parseUsgs } from "@/sources/official";

const fx = (f: string) => readFileSync(`${__dirname}/fixtures/official/${f}`, "utf8");

describe("official data, read as served (real replies, 2026-12-01)", () => {
  it("NY Fed: the fed funds effective rate with its target range", () => {
    const [r] = parseNyFedRates("EFFR", JSON.parse(fx("nyfed-effr.json")));
    expect(r).toMatchObject({ subject: "EFFR:2026-11-30", value: 3.89, day: "2026-11-30" });
    expect(r!.detail).toMatchObject({ targetFrom: 3.75, targetTo: 4 });
  });

  it("Treasury: the 10-year par yield and every tenor for each day", () => {
    const rs = parseTreasuryYields(fx("treasury-yield.xml"));
    expect(rs[0]).toMatchObject({ subject: "UST:2026-11-02", value: 4.91 });
    expect((rs[0]!.detail.tenors as Record<string, number>)["2YEAR"]).toBe(4.59);
  });

  it("Freddie Mac: the weekly 30-year rate", () => {
    const rs = parsePmms(fx("pmms.csv"));
    expect(rs[rs.length - 1]).toMatchObject({ subject: "PMMS30:2026-11-25", value: 7.21 });
  });

  it("NASA and NOAA: the latest monthly global temperature", () => {
    const g = parseGistemp(fx("gistemp.csv"));
    expect(g[g.length - 1]).toMatchObject({ subject: "GISTEMP:2026-10", value: 1.55 });
    expect(parseNoaaGlobal(fx("noaa-global-oct.csv"), 10)).toMatchObject({ subject: "NOAAGLOBAL:2026-10", value: 1.43 });
  });

  it("USGS and the hurricane center: counts with the largest event", () => {
    const u = parseUsgs({ features: [{ properties: { mag: 6.1, place: "A", time: 1, url: "u" } }, { properties: { mag: 4.7, place: "B", time: 2, url: "v" } }] }, "2026-12-01");
    expect(u).toMatchObject({ value: 2, detail: { m6plus: 1, largest: { mag: 6.1, place: "A" } } });
    expect(parseNhc({ activeStorms: [] }, "2026-12-01").value).toBe(0);
  });
});

describe("attention (logged only)", () => {
  it("reads Apple's chart in order and Google's trending searches", async () => {
    const { parseAppleChart, parseTrends } = await import("@/sources/attention");
    const c = parseAppleChart(JSON.parse(fx("apple-top-free.json")));
    expect(c.entries[0]).toMatchObject({ rank: 1, name: "TikTok Pro - Events", developer: "TikTok Ltd." });
    const t = parseTrends(fx("google-trends.xml"));
    expect(t[0]).toEqual({ query: "who died today", approxTraffic: 5000 });
  });
});
