import { describe, expect, it } from "vitest";
import { matchIntl, numbersAgree, parseGamma, wordsAgree } from "@/sources/polyintl";

// Shapes as read live from gamma-api.polymarket.com/markets on 2026-12-03.

describe("international Polymarket reader", () => {
  it("keeps open YES/NO markets, reads the midpoint, and leaves out sports, temperatures and other outcome sets", () => {
    const qs = parseGamma([
      { id: "1", question: "Will the Fed cut rates by 25 bps after the December 2026 meeting?", slug: "fed-25", outcomes: '["Yes", "No"]', outcomePrices: '["0.04", "0.96"]', bestBid: 0.03, bestAsk: 0.05, endDate: "2026-12-09T23:59:00Z", active: true, closed: false, acceptingOrders: true, events: [{ slug: "fed-decision-in-december" }] },
      { id: "2", question: "Chiefs vs. Rams", outcomes: '["Chiefs", "Rams"]', outcomePrices: '["0.52", "0.48"]', bestBid: 0.51, bestAsk: 0.53 },
      { id: "3", question: "Will the Chiefs win?", outcomes: '["Yes", "No"]', outcomePrices: '["0.5", "0.5"]', bestBid: 0.49, bestAsk: 0.51, sportsMarketType: "moneyline" },
      { id: "4", question: "Thin market?", outcomes: '["Yes", "No"]', outcomePrices: '["0.3", "0.7"]', bestBid: 0.1, bestAsk: 0.6, lastTradePrice: 0.35 },
      { id: "5", question: "Closed?", outcomes: '["Yes", "No"]', outcomePrices: '["1", "0"]', closed: true },
      { id: "6", question: "Will the highest temperature in Chicago be between 60-61°F on December 3?", outcomes: '["Yes", "No"]', bestBid: 0.005, bestAsk: 0.007 },
    ]);
    expect(qs.map((x) => x.id)).toEqual(["polyintl:1", "polyintl:4"]);
    expect(qs[0]).toMatchObject({ p: 0.04, basis: "midpoint", url: "https://polymarket.com/event/fed-decision-in-december" });
    // A spread of 50 points gives no useful midpoint: the last trade is used.
    expect(qs[1]).toMatchObject({ p: 0.35, basis: "last trade" });
  });

  it("matches only when the numbers agree", () => {
    expect(numbersAgree("Will Bitcoin be above $59,000 on December 3?", "Bitcoin price on Dec 3, 2026? $59,000 or above")).toBe(true);
    expect(numbersAgree("Will Bitcoin be above $59,250 on December 3?", "Bitcoin price on Dec 3, 2026? $59,000 or above")).toBe(false);
    expect(numbersAgree("Will Bitcoin be above $59,000 on December 3?", "Bitcoin price on Dec 4, 2026? $59,000 or above")).toBe(false);
    expect(numbersAgree("Fed decreases rates by 25 bps in December 2026?", "Fed cut of 50 bps in December?")).toBe(false);
  });

  it("needs the same subject, not just the same name, and the same negations", () => {
    expect(wordsAgree("Xi Jinping out before 2027?", "Will Xi Jinping be Time Person of the Year in 2026? Xi Jinping")).toBe(false);
    expect(wordsAgree("Will Benjamin Netanyahu be the next leader out before 2027?", "Will Benjamin Netanyahu be Time Person of the Year in 2026? Benjamin Netanyahu")).toBe(false);
    expect(wordsAgree("Will no Fed rate cuts happen in 2026?", "Will the Fed cut rates 2 times? Exactly 2 cuts")).toBe(false);
    expect(wordsAgree("Will Trump pardon Jensen Huang before 2027?", "Will Jensen Huang receive a presidential pardon before Jan 1, 2027? Jensen Huang")).toBe(true);
    expect(wordsAgree("Will Donald Trump be TIME Person of the Year 2026?", "Will Donald Trump be Time Person of the Year in 2026? Donald Trump")).toBe(true);
  });

  it("pairs each watched market with its best international question, within a few days of its deadline", () => {
    const close = new Date("2026-12-09T19:00:00Z");
    const intl = parseGamma([
      { id: "a", question: "Will the Fed decrease interest rates by 25 bps after the December 2026 meeting?", outcomes: '["Yes", "No"]', bestBid: 0.01, bestAsk: 0.02, endDate: "2026-12-09T23:59:00Z" },
      { id: "b", question: "Will the Fed decrease interest rates by 50+ bps after the December 2026 meeting?", outcomes: '["Yes", "No"]', bestBid: 0.001, bestAsk: 0.002, endDate: "2026-12-09T23:59:00Z" },
      { id: "c", question: "Will the Fed decrease interest rates by 25 bps after the March 2027 meeting?", outcomes: '["Yes", "No"]', bestBid: 0.2, bestAsk: 0.22, endDate: "2027-03-17T23:59:00Z" },
    ]);
    const m = matchIntl(
      [
        { key: "kalshi:FED-25", text: "Fed decreases interest rates by 25 bps after the December 2026 meeting", closeTime: close },
        { key: "kalshi:OTHER", text: "Will it snow in Miami in December?", closeTime: close },
      ],
      intl,
    );
    expect(m.get("kalshi:FED-25")?.q.id).toBe("polyintl:a");
    expect(m.has("kalshi:OTHER")).toBe(false);
  });
});
