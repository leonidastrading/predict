import { describe, expect, it } from "vitest";
import { checkBasicAuth, checkCronAuth } from "@/lib/auth";
import { normaliseCategory, tradableInMI } from "@/lib/categories";
import { csvCell, toCsv } from "@/lib/csv";
import { DEFAULT_SETTINGS } from "@/lib/settings";
import { ago, etDay, fmtET } from "@/lib/time";

describe("Michigan tagging", () => {
  const policy = DEFAULT_SETTINGS.mi_policy;
  it("blocks sports and allows the rest, from the config flag", () => {
    expect(tradableInMI(normaliseCategory("kalshi", "Sports"), policy)).toBe(false);
    expect(tradableInMI(normaliseCategory("polyus", "sports"), policy)).toBe(false);
    expect(tradableInMI(normaliseCategory("kalshi", "Economics"), policy)).toBe(true);
    expect(tradableInMI(normaliseCategory("kalshi", "Climate and Weather"), policy)).toBe(true);
    expect(tradableInMI("sports", { ...policy, blockedCategories: [] })).toBe(true);
    expect(tradableInMI("politics", { ...policy, blockedCategories: ["politics", "sports"] })).toBe(false);
  });
  it("finds inflation, jobs and rates markets by title", () => {
    expect(normaliseCategory("kalshi", "Economics", "CPI in November 2026")).toBe("inflation");
    expect(normaliseCategory("kalshi", "Economics", "Nonfarm payrolls above 150k")).toBe("jobs");
    expect(normaliseCategory("polyus", "finance", "Fed rate cut in December?")).toBe("rates");
    expect(normaliseCategory("kalshi", "Sports", "CPI Bowl")).toBe("sports");
  });
});

describe("auth", () => {
  const h = (u: string, p: string) => `Basic ${btoa(`${u}:${p}`)}`;
  it("fails closed when not configured", () => {
    expect(checkBasicAuth(h("a", "b"), undefined, undefined)).toBe(false);
    expect(checkCronAuth("Bearer x", undefined)).toBe(false);
  });
  it("checks user and password", () => {
    expect(checkBasicAuth(h("owner", "pw:with:colons"), "owner", "pw:with:colons")).toBe(true);
    expect(checkBasicAuth(h("owner", "wrong"), "owner", "right")).toBe(false);
    expect(checkBasicAuth("Basic !!!", "owner", "right")).toBe(false);
    expect(checkBasicAuth(null, "owner", "right")).toBe(false);
    expect(checkCronAuth("Bearer s3cret", "s3cret")).toBe(true);
    expect(checkCronAuth("Bearer nope", "s3cret")).toBe(false);
  });
});

describe("plain language and ET times", () => {
  it("says about, never a tilde", () => {
    const now = new Date("2026-12-01T12:00:00Z");
    expect(ago(new Date("2026-12-01T11:55:00Z"), now)).toBe("about 5 minutes ago");
    expect(ago(new Date("2026-12-01T09:00:00Z"), now)).toBe("about 3 hours ago");
    expect(ago(null, now)).toBe("never");
  });
  it("formats in Eastern Time", () => {
    expect(fmtET("2026-12-01T17:05:00Z")).toContain("12:05 PM");
    expect(fmtET("2026-12-01T17:05:00Z")).toMatch(/EST/);
    expect(fmtET("2026-07-01T17:05:00Z")).toMatch(/1:05 PM EDT/);
    expect(etDay("2026-12-02T03:00:00Z")).toBe("2026-12-01");
  });
});

describe("csv", () => {
  it("quotes and neutralises formulas", () => {
    expect(csvCell('a,"b"')).toBe('"a,""b"""');
    expect(csvCell("=HYPERLINK(1)")).toBe("'=HYPERLINK(1)");
    expect(csvCell("-0.25")).toBe("-0.25");
    expect(toCsv(["x", "y"], [{ x: 1, y: null }])).toBe("x,y\r\n1,\r\n");
  });
});
