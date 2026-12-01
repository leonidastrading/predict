import { describe, expect, it } from "vitest";
import { lagByFeed, measure, moveLag, stateAt, summarize, type SpreadEvent } from "@/desks/news/spreads";

const T0 = Date.UTC(2026, 11, 1, 15, 0);
const min = (m: number) => T0 + m * 60_000;

describe("spreads around the news", () => {
  it("takes the price in force at a moment: the last logged at or before it, if fresh and two-sided", () => {
    const snaps = [{ at: min(-30), bid: 0.4, ask: 0.42 }, { at: min(10), bid: 0.3, ask: 0.4 }];
    expect(stateAt(snaps, min(0))).toEqual({ bid: 0.4, ask: 0.42 });
    expect(stateAt(snaps, min(20))).toEqual({ bid: 0.3, ask: 0.4 });
    expect(stateAt(snaps, min(-40))).toBeNull();
    expect(stateAt([{ at: min(-500), bid: 0.4, ask: 0.42 }], min(0))).toBeNull(); // too old
    expect(stateAt([{ at: min(-5), bid: null, ask: 0.42 }], min(0))).toBeNull();
  });

  it("measures the bid-ask and the cross-venue spread before and after, polarity applied", () => {
    const own = [{ at: min(-30), bid: 0.4, ask: 0.42 }, { at: min(10), bid: 0.35, ask: 0.45 }];
    const other = [{ at: min(-30), bid: 0.57, ask: 0.59 }, { at: min(40), bid: 0.45, ask: 0.47 }];
    const m = measure(T0, own, other, true);
    expect(m.bidAsk).toEqual([0.02, 0.1, 0.1, 0.1]);
    // inverted: compare 0.41 with 1 - 0.58 = 0.42, then 0.40 with 0.42, then 0.40 with 1 - 0.46 = 0.54
    expect(m.crossVenue).toEqual([0.01, 0.02, 0.02, 0.14]);
  });

  it("summarises how many widened and the median change", () => {
    const e = (bidAsk: (number | null)[], crossVenue: (number | null)[] | null): SpreadEvent => ({
      newsId: 1, headline: "h", feed: "bbc.top", firstSeenAt: new Date(T0), seenAt: new Date(T0), lagMinutes: null, movedBeforeSeen: false,
      venue: "kalshi", marketId: "m", title: "t", bidAsk, crossVenue, pairOther: null,
    });
    const s = summarize([e([0.02, 0.06, 0.03, 0.02], [0.01, 0.05, 0.02, 0.01]), e([0.04, 0.02, 0.04, null], null), e([null, 0.1, 0.1, 0.1], null)]);
    expect(s.events).toBe(3);
    expect(s.measured).toEqual([2, 2, 1]);
    expect(s.widened).toEqual([1, 1, 0]);
    expect(s.narrowed).toEqual([1, 0, 0]);
    expect(s.medianChange[0]).toBeCloseTo(0.01, 6);
    expect(s.pairedEvents).toBe(1);
    expect(s.pairedMedianChange[0]).toBeCloseTo(0.04, 6);
  });

  it("measures minutes until the market first moves 2 cents, and the median lag per feed", () => {
    const snaps = [
      { at: min(-30), bid: 0.4, ask: 0.42 }, // mid 0.41
      { at: min(5), bid: 0.41, ask: 0.43 }, // 1 cent: not a move
      { at: min(12), bid: 0.43, ask: 0.45 }, // 3 cents: the move
    ];
    expect(moveLag(snaps, T0)).toBe(12);
    expect(moveLag([{ at: min(-30), bid: 0.4, ask: 0.42 }], T0)).toBeNull();
    const ev = (feed: string, lag: number | null, before = false) => ({
      newsId: 1, headline: "h", feed, firstSeenAt: new Date(T0), seenAt: new Date(T0), lagMinutes: lag, movedBeforeSeen: before,
      venue: "kalshi", marketId: "m", title: "t", bidAsk: [], crossVenue: null, pairOther: null,
    });
    expect(lagByFeed([ev("npr", 10), ev("npr", 30, true), ev("npr", null), ev("bbc", 4)])).toEqual([
      { feed: "npr", headlines: 3, moved: 2, medianLagMinutes: 20, movedBeforeSeen: 1 },
      { feed: "bbc", headlines: 1, moved: 1, medianLagMinutes: 4, movedBeforeSeen: 0 },
    ]);
  });
});
