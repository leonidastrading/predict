import { describe, expect, it } from "vitest";
import { matchCrowd, parseManifold, parsePredictIt } from "@/jobs/crowds";

describe("other forecasters (logged only)", () => {
  it("reads PredictIt contracts and Manifold binary questions", () => {
    const pi = parsePredictIt({ markets: [{ name: "Who will win the 2028 Republican presidential nomination?", url: "u", contracts: [{ id: 1, name: "JD Vance", lastTradePrice: 0.28, status: "Open" }, { id: 2, name: "X", lastTradePrice: 0.1, status: "Closed" }, { id: 3, name: "Y", lastTradePrice: null, status: "Open" }] }] });
    expect(pi).toEqual([{ id: "predictit:1", text: "Who will win the 2028 Republican presidential nomination? JD Vance", p: 0.28, url: "u" }]);
    expect(parseManifold([{ id: "a", question: "Q?", probability: 0.4, outcomeType: "BINARY", isResolved: false }, { id: "b", question: "R?", probability: 0.4, outcomeType: "MULTIPLE_CHOICE" }])).toHaveLength(1);
  });

  it("matches by text and keeps only strong matches", () => {
    const ours = [
      { key: "kalshi:K1", text: "Will JD Vance be the 2028 Republican presidential nominee? JD Vance" },
      { key: "kalshi:K2", text: "Will the Fed cut rates in December 2026?" },
    ];
    const crowd = [
      { id: "predictit:1", text: "Who will win the 2028 Republican presidential nomination? JD Vance", p: 0.28, url: "u" },
      { id: "predictit:9", text: "Who will win the 2028 Democratic presidential nomination? Gavin Newsom", p: 0.2, url: "u" },
    ];
    const m = matchCrowd(ours, crowd, 0.5);
    expect(m.get("kalshi:K1")?.q.id).toBe("predictit:1");
    expect(m.has("kalshi:K2")).toBe(false);
  });
});
