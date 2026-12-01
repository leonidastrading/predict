import { describe, expect, it } from "vitest";
import events from "./fixtures/kalshi-events.json";
import kBook from "./fixtures/kalshi-orderbook.json";
import kSeries from "./fixtures/kalshi-series.json";
import pMarkets from "./fixtures/polyus-markets.json";
import pBook from "./fixtures/polyus-book.json";
import pSettlement from "./fixtures/polyus-settlement.json";
import {
  kalshiBookSnapshot,
  kalshiFeeSchedule,
  kalshiListSnapshot,
  parseKalshiCatalogue,
  parseKalshiResolution,
  type KalshiEvent,
  type KalshiMarket,
  type KalshiSeries,
} from "@/venues/kalshi";
import {
  parsePolyCatalogue,
  parsePolyResolution,
  polyBookSnapshot,
  polyListSnapshot,
  type PolyUsBook,
  type PolyUsMarket,
} from "@/venues/polyus";

const ev = (events as { events: KalshiEvent[] }).events[0]!;
const mk = ev.markets![0]!;
const series = (kSeries as { series: KalshiSeries }).series;
const now = new Date("2026-12-01T12:00:00Z");

describe("Kalshi", () => {
  it("keeps the resolution rules verbatim and drops price fields from the catalogue", () => {
    const r = parseKalshiCatalogue(ev, mk, series);
    expect(r.rulesPrimary).toBe(mk.rules_primary);
    expect(r.rulesSecondary).toBeNull(); // the venue sent a single space
    expect(r.venueCategory).toBe("Science and Technology");
    expect(r.settlementSources?.[0]?.name).toBe("The Guardian");
    expect(JSON.stringify(r.raw)).not.toContain("yes_bid_dollars");
    expect(r.feeSchedule).toMatchObject({ model: "quadratic", venueFeeType: "quadratic", multiplier: 1 });
  });

  it("marks the fee schedule pending, not guessed, when the series is unknown", () => {
    expect(kalshiFeeSchedule(null).model).toBe("pending");
    expect(parseKalshiCatalogue(ev, mk, null).feeSchedule.model).toBe("pending");
  });

  it("turns the bids-only book into YES bids and implied YES asks", () => {
    const s = kalshiBookSnapshot("T", (kBook as { orderbook_fp: never }).orderbook_fp, now);
    // From the docs' worked example: best YES bid 0.42, best YES ask 1 - 0.56 = 0.44.
    expect(s.yesBid).toBe(0.42);
    expect(s.yesAsk).toBe(0.44);
    expect(s.noBid).toBe(0.56);
    expect(s.noAsk).toBe(0.58);
    expect(s.yesBids?.[0]).toEqual([0.42, 13]);
    expect(s.yesBids?.[1]).toEqual([0.41, 10]);
    expect(s.yesAsks?.[0]).toEqual([0.44, 17]);
    expect(s.yesAsks?.[1]).toEqual([0.55, 20]);
    expect(s.yesBids).toHaveLength(5);
  });

  it("reads list prices and treats 0 bids / $1 asks as nothing resting", () => {
    const s = kalshiListSnapshot(mk, now);
    expect(s).toMatchObject({ yesBid: 0.1, yesAsk: 0.12, noBid: 0.88, noAsk: 0.9, lastPrice: 0.12, volume24h: 221.21 });
    const sports = ev.markets ? (events as { events: KalshiEvent[] }).events[1]!.markets![0]! : mk;
    const s2 = kalshiListSnapshot(sports, now);
    expect(s2.yesBid).toBeNull();
    expect(s2.noAsk).toBeNull();
    expect(s2.yesAsk).toBe(0.24);
  });

  it("records only published results", () => {
    expect(parseKalshiResolution(mk)).toBeNull();
    const settled = { ...mk, status: "finalized", result: "no", settlement_value_dollars: "0.0000", settlement_ts: "2026-12-01T01:00:00Z" } as KalshiMarket;
    expect(parseKalshiResolution(settled)).toMatchObject({ outcome: "no", settlementValue: 0, resolvedAt: "2026-12-01T01:00:00Z" });
    expect(parseKalshiResolution({ ...mk, status: "disputed" } as KalshiMarket)?.outcome).toBe("disputed");
  });
});

describe("Polymarket US", () => {
  const m = (pMarkets as { markets: PolyUsMarket[] }).markets[0]!;

  it("uses the market description as the verbatim rules and the market fee coefficient", () => {
    const r = parsePolyCatalogue(m);
    expect(r.rulesPrimary).toBe(m.description);
    expect(r.feeSchedule).toMatchObject({ model: "quadratic", coefficient: m.feeCoefficient });
    expect(JSON.stringify(r.raw)).not.toContain("bestBidQuote");
    expect(r.marketId).toBe(m.slug);
  });

  it("reads the book: bids best-first, offers best-first, NO side implied", () => {
    const s = polyBookSnapshot(m.slug, pBook as PolyUsBook, now);
    const bids = (pBook as PolyUsBook).marketData.bids ?? [];
    const offers = (pBook as PolyUsBook).marketData.offers ?? [];
    if (bids.length && offers.length) {
      const bestBid = Math.max(...bids.map((b) => Number(b.px.value)));
      const bestAsk = Math.min(...offers.map((o) => Number(o.px.value)));
      expect(s.yesBid).toBe(bestBid);
      expect(s.yesAsk).toBe(bestAsk);
      expect(s.noAsk).toBeCloseTo(1 - bestBid, 4);
      expect(s.noBid).toBeCloseTo(1 - bestAsk, 4);
      for (let i = 1; i < (s.yesBids?.length ?? 0); i++) expect(s.yesBids![i]![0]).toBeLessThan(s.yesBids![i - 1]![0]);
      for (let i = 1; i < (s.yesAsks?.length ?? 0); i++) expect(s.yesAsks![i]![0]).toBeGreaterThan(s.yesAsks![i - 1]![0]);
    }
    expect(s.source).toBe("book");
  });

  it("reads list prices", () => {
    const s = polyListSnapshot({ ...m, bestBidQuote: { value: "0.30" }, bestAskQuote: { value: "0.32" } }, now);
    expect(s).toMatchObject({ yesBid: 0.3, yesAsk: 0.32, noBid: 0.68, noAsk: 0.7 });
  });

  it("records a result only for resolved markets", () => {
    expect(parsePolyResolution(m, pSettlement as never)).toBeNull();
    const r = parsePolyResolution({ ...m, status: "MARKET_STATUS_RESOLVED" }, pSettlement as never);
    expect(r).toMatchObject({ outcome: "no", settlementValue: 0 });
  });
});
