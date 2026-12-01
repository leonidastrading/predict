import { describe, expect, it } from "vitest";
import { ensembleProb, parseEnsemble } from "@/sources/openmeteo";

describe("Open-Meteo ensemble", () => {
  it("reads every member's daily high and low, control run included", () => {
    const days = parseEnsemble({
      daily: {
        time: ["2026-12-02", "2026-12-03"],
        temperature_2m_max: [45.2, 47.0],
        temperature_2m_max_member01: [44.6, 48.1],
        temperature_2m_max_member02: [46.4, null],
        temperature_2m_min: [30.1, 31.0],
        temperature_2m_min_member01: [29.5, 32.2],
        temperature_2m_mean: [40, 41],
      },
    });
    expect(days).toEqual([
      { day: "2026-12-02", tmax: [45.2, 44.6, 46.4], tmin: [30.1, 29.5] },
      { day: "2026-12-03", tmax: [47.0, 48.1], tmin: [31.0, 32.2] },
    ]);
  });

  it("counts members whose whole-degree value lands in the range, smoothed", () => {
    const r = ensembleProb([44.4, 44.6, 45.5, 46.6, 47.2], { lo: 45, hi: 46 });
    expect(r.inRange).toBe(2); // 44.6 -> 45, 45.5 -> 46
    expect(r.p).toBeCloseTo(3 / 7, 6);
    expect(ensembleProb([50, 60], { lo: null, hi: 55 }).inRange).toBe(1);
  });
});
