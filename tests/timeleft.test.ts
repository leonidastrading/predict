import { describe, expect, it } from "vitest";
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
