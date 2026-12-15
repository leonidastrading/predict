import { describe, expect, it } from "vitest";
import { summarizeBook } from "@/jobs/bookSummary";
import type { Position } from "@/lib/ledger";

const pos = (o: Partial<Position> & { side?: "yes" | "no"; contracts?: number }): Position => ({
  key: o.key ?? "k",
  desk: o.desk ?? "data",
  openedAt: new Date("2026-12-10T12:00:00Z"),
  day: "2026-12-10",
  category: o.category ?? "weather",
  legs: [
    {
      callId: 1, venue: "kalshi", marketId: o.key ?? "k", title: "High in NYC 40-41", side: o.side ?? "yes",
      contracts: o.contracts ?? 10, avgPrice: 0.4, cost: o.cost ?? 4, fee: 0.1, outcome: null, payout: null,
    },
  ],
  groups: [],
  cost: o.cost ?? 4,
  fees: 0.1,
  status: o.status ?? "open",
  payout: null,
  pnl: o.pnl ?? null,
  closedAt: o.closedAt ?? null,
});

describe("book summary", () => {
  it("splits settled and open positions by desk and category and marks open ones at the midpoint", () => {
    const s = summarizeBook(
      [
        pos({ key: "a", status: "closed", pnl: -4.1, closedAt: new Date("2026-12-11T05:00:00Z") }),
        pos({ key: "b", status: "closed", pnl: 5.9, closedAt: new Date("2026-12-11T06:00:00Z"), desk: "news", category: "politics" }),
        pos({ key: "c", side: "no" }),
        pos({ key: "d" }),
      ],
      new Map([["kalshi|c", 0.3]]),
    );
    expect(s.byDesk.data).toEqual({ closed: 1, settledPnl: -4.1, won: 0, open: 2, openCost: 8.2, openMark: 2.9 });
    expect(s.byDesk.news!.won).toBe(1);
    expect(s.byDeskCategory["news/politics"]!.settledPnl).toBe(5.9);
    expect(s.settledByDay).toEqual({ "2026-12-11": 1.8 });
    expect(s.open.map((x) => x.mark)).toEqual([null, 2.9]);
  });
});
