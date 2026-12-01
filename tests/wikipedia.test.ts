import { describe, expect, it } from "vitest";
import { looksLikeName, parsePageviews } from "@/sources/wikipedia";

describe("Wikipedia pageviews (logged only)", () => {
  it("takes a market's subtitle only when it reads like a name", () => {
    expect(looksLikeName("Donald J. Trump Jr.")).toBe("Donald J. Trump Jr.");
    expect(looksLikeName("Chris Van Hollen")).toBe("Chris Van Hollen");
    expect(looksLikeName("Above 4.2%")).toBeNull();
    expect(looksLikeName("Yes")).toBeNull();
    expect(looksLikeName("JD Vance and Donald Trump Jr.")).toBeNull();
  });

  it("reads daily views as published", () => {
    expect(parsePageviews({ items: [{ timestamp: "2026113000", views: 1234 }, { timestamp: "bad" }] })).toEqual([{ day: "2026-11-30", views: 1234 }]);
  });
});
