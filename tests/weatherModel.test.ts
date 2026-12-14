import { describe, expect, it } from "vitest";
import { asOf, blendMisses, estimateAt, firstVersionAt, stationLean, type WxHistory } from "@/desks/data/weatherModel";
import { WEATHER_RULES } from "@/desks/data/weatherRules";

const H = 3600_000;
const DAY0 = Date.parse("2026-11-01T05:00:00Z");

/** A history of `days` past days per station: forecast `f`, reading f + miss(i), each reading logged 30 hours after its day began. */
function history(stations: Record<string, { f: number; ens?: number; miss: (i: number) => number }>, days: number): WxHistory {
  const h: WxHistory = { days: new Map(), nws: new Map(), ens: new Map() };
  for (const [station, s] of Object.entries(stations)) {
    for (let i = 0; i < days; i++) {
      const dayStart = DAY0 + i * 24 * H;
      const day = new Date(dayStart).toISOString().slice(0, 10);
      const subject = `wx.tmax:${station}:${day}`;
      const ens = s.ens ?? s.f;
      h.days.set(subject, { subject, station, kind: "tmax", day, dayStart, actual: { value: (s.f + ens) / 2 + s.miss(i), seenAt: dayStart + 30 * H } });
      h.nws.set(subject, [{ value: s.f, seenAt: dayStart - 40 * H }]);
      h.ens.set(subject, [{ value: ens, seenAt: dayStart - 40 * H, members: Array.from({ length: 51 }, () => ens) }]);
    }
  }
  return h;
}

function addDay(h: WxHistory, station: string, dayStart: number, nws: number, ens: number, seenAt: number) {
  const day = new Date(dayStart).toISOString().slice(0, 10);
  const subject = `wx.tmax:${station}:${day}`;
  h.days.set(subject, { subject, station, kind: "tmax", day, dayStart, actual: null });
  h.nws.set(subject, [{ value: nws, seenAt }]);
  h.ens.set(subject, [{ value: ens, seenAt, members: Array.from({ length: 51 }, () => ens) }]);
  return { subject, station, kind: "tmax" as const, dayStart };
}

describe("the weather estimate, second version", () => {
  it("reads a series as it stood at a moment", () => {
    const rows = [{ value: 1, seenAt: 10 }, { value: 2, seenAt: 20 }];
    expect(asOf(rows, 5)).toBeNull();
    expect(asOf(rows, 15)!.value).toBe(1);
    expect(asOf(rows, 20)!.value).toBe(2);
  });

  it("moves the forecast by the station's own lean, pulled toward zero while its record is short", () => {
    const misses = [0, 1, -1, 2, -2];
    // Station A runs 3°F warmer than forecast every day; B and C are unbiased.
    const h = history({ KAAA: { f: 60, miss: (i) => 3 + misses[i % 5]! }, KBBB: { f: 50, miss: (i) => misses[i % 5]! }, KCCC: { f: 40, miss: (i) => misses[i % 5]! } }, 60);
    const at = DAY0 + 60 * 24 * H;
    const all = blendMisses(h, "tmax", 24, at);
    // Readings come 30 hours after a day begins, so the last day's is not in yet: 59 days per station.
    expect(all).toHaveLength(177);
    const lean = stationLean(all);
    // 59 days at about +3, pulled toward zero as if 5 more days had no miss (the small misses add 2 over 59 days).
    const prior = WEATHER_RULES.estimate.leanPriorDays;
    expect(lean.get("KAAA")!.lean).toBeCloseTo((3 * 59 + 2) / (59 + prior), 6);
    expect(lean.get("KBBB")!.lean).toBeCloseTo(2 / (59 + prior), 6);

    // Tomorrow at A: forecast 70, so the reading most likely lands near 73.
    const d = addDay(h, "KAAA", at + 24 * H, 70, 70, at);
    const near73 = estimateAt(h, d, { lo: 71, hi: 75 }, at);
    const near70 = estimateAt(h, d, { lo: 68, hi: 70 }, at);
    expect(near73.ok && near70.ok).toBe(true);
    if (near73.ok && near70.ok) {
      expect(near73.p).toBeGreaterThan(0.95);
      expect(near70.p).toBeLessThan(0.05);
      expect(near73.lean).toBeCloseTo(lean.get("KAAA")!.lean, 6);
      expect(near73.stationDays).toBe(59);
      expect(near73.allDays).toBe(177);
    }
  });

  it("averages the Weather Service forecast with the ensemble's middle value, never the raw share of runs", () => {
    const h = history({ KAAA: { f: 60, miss: (i) => [0, 1, -1, 2, -2][i % 5]! }, KBBB: { f: 50, miss: (i) => [0, 1, -1, 2, -2][i % 5]! } }, 80);
    const at = DAY0 + 80 * 24 * H;
    // The Weather Service says 70 and every ensemble run says 80: the estimate centres on 75.
    const d = addDay(h, "KBBB", at + 24 * H, 70, 80, at);
    const e = estimateAt(h, d, { lo: 79, hi: 81 }, at);
    const mid = estimateAt(h, d, { lo: 74, hi: 76 }, at);
    expect(e.ok && mid.ok).toBe(true);
    if (e.ok && mid.ok) {
      expect(e.forecast).toBe(75);
      expect(e.p).toBeLessThan(0.05);
      expect(mid.p).toBeGreaterThan(0.6);
    }
    // The first version gave the 79-81 range about half, from the runs alone.
    expect(firstVersionAt(h, d, { lo: 79, hi: 81 }, at)!).toBeGreaterThan(0.45);
  });

  it("uses no reading that was not yet logged, and waits for the station's own record", () => {
    const h = history({ KAAA: { f: 60, miss: () => 1 }, KBBB: { f: 50, miss: () => 0 } }, 90);
    // Readings are logged 30 hours after each day begins: at the start of day 80, days 79 and later are not in yet.
    const at = DAY0 + 80 * 24 * H;
    expect(blendMisses(h, "tmax", 24, at)).toHaveLength(2 * 79);
    // A station with too few days of its own gets no estimate.
    const h2 = history({ KAAA: { f: 60, miss: () => 0 } }, 200);
    const few = history({ KNEW: { f: 60, miss: () => 0 } }, WEATHER_RULES.estimate.minStationDays - 1);
    for (const [k, v] of few.days) h2.days.set(k, v);
    for (const [k, v] of few.nws) h2.nws.set(k, v);
    for (const [k, v] of few.ens) h2.ens.set(k, v);
    const at2 = DAY0 + 200 * 24 * H;
    const d = addDay(h2, "KNEW", at2 + 24 * H, 60, 60, at2);
    expect(estimateAt(h2, d, { lo: 59, hi: 61 }, at2)).toEqual({ ok: false, why: `still building this station's own record (${WEATHER_RULES.estimate.minStationDays} days needed)` });
    // And none at all before enough misses are on record across stations.
    const h3 = history({ KAAA: { f: 60, miss: () => 0 } }, 20);
    const d3 = addDay(h3, "KAAA", DAY0 + 21 * 24 * H, 60, 60, DAY0 + 20 * 24 * H);
    expect(estimateAt(h3, d3, { lo: 59, hi: 61 }, DAY0 + 20 * 24 * H)).toEqual({ ok: false, why: `still building the forecast's track record (${WEATHER_RULES.estimate.minAllDays} station-days needed)` });
  });
});
