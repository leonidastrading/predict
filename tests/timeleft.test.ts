import { describe, expect, it } from "vitest";
import { marketClosed } from "@/lib/callStatus";
import { timeLeft } from "@/lib/time";

describe("time left before a market closes", () => {
  const now = new Date("2026-12-02T03:00:00Z");
  const at = (mins: number) => new Date(now.getTime() + mins * 60_000);
  it("says days and hours, hours and minutes, or minutes", () => {
    expect(timeLeft(at(3 * 1440 + 4 * 60 + 30), now)).toBe("3 days 4 hours");
    expect(timeLeft(at(1440), now)).toBe("1 day");
    expect(timeLeft(at(5 * 60 + 12), now)).toBe("5 hours 12 minutes");
    expect(timeLeft(at(60), now)).toBe("1 hour");
    expect(timeLeft(at(40), now)).toBe("40 minutes");
    expect(timeLeft(new Date(now.getTime() + 20_000), now)).toBe("under a minute");
  });
  it("is null once the close has passed or is unknown", () => {
    expect(timeLeft(at(-5), now)).toBeNull();
    expect(timeLeft(null, now)).toBeNull();
  });
});

describe("closed-markets filter", () => {
  const now = new Date("2026-12-03T12:00:00Z");
  const base = { resolution: null, nowBasis: null, currentCloseTime: null } as Parameters<typeof marketClosed>[0];
  it("counts a market as closed once settled, priced at the close, or past its close time", () => {
    expect(marketClosed({ ...base, nowBasis: "settled" }, now)).toBe(true);
    expect(marketClosed({ ...base, nowBasis: "at close" }, now)).toBe(true);
    expect(marketClosed({ ...base, currentCloseTime: new Date("2026-12-03T11:59:00Z") }, now)).toBe(true);
  });
  it("keeps a market open before its close time, or with no close time", () => {
    expect(marketClosed({ ...base, nowBasis: "latest", currentCloseTime: new Date("2026-12-10T13:29:00Z") }, now)).toBe(false);
    expect(marketClosed(base, now)).toBe(false);
  });
});
