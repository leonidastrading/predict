import { describe, expect, it, vi, afterEach } from "vitest";
import { alpacaMissing, changesFromVintage, fetchAlpacaNews, parseAlpacaNews, parseBskyMentions, parseFred } from "@/sources/apis";

afterEach(() => vi.restoreAllMocks());

describe("Alpaca news (docs.alpaca.markets)", () => {
  it("turns articles into headlines with their own time, and needs both keys", async () => {
    const items = parseAlpacaNews({ news: [{ id: 42, headline: "Fed holds rates", summary: "", created_at: "2026-12-01T15:00:00Z", url: null, source: "benzinga", symbols: [] }] });
    expect(items).toEqual([{ key: "alpaca:42", title: "Fed holds rates", summary: null, url: null, publishedAt: new Date("2026-12-01T15:00:00Z") }]);
    expect(alpacaMissing({})).toEqual(["ALPACA_API_KEY_ID", "ALPACA_API_SECRET_KEY"]);
    const seen: { url: string; method: string; headers: Record<string, string> }[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (u, init) => {
      seen.push({ url: String(u), method: String(init?.method), headers: init?.headers as Record<string, string> });
      return new Response(JSON.stringify({ news: [], next_page_token: null }), { status: 200 });
    });
    await fetchAlpacaNews({}, { ALPACA_API_KEY_ID: "id", ALPACA_API_SECRET_KEY: "secret" });
    expect(seen[0]).toMatchObject({ method: "GET", url: "https://data.alpaca.markets/v1beta1/news?limit=50&sort=desc" });
    expect(seen[0]!.headers["APCA-API-KEY-ID"]).toBe("id");
  });
});

describe("Bluesky mentions", () => {
  it("counts posts an hour over the span of the newest posts, keeping no text", () => {
    const posts = Array.from({ length: 11 }, (_, i) => ({ indexedAt: new Date(Date.UTC(2026, 11, 1, 15, i * 6)).toISOString(), record: { createdAt: "x" } }));
    const m = parseBskyMentions("bitcoin", { posts });
    expect(m).toMatchObject({ term: "bitcoin", posts: 11, perHour: 11 });
    expect(Object.keys(m)).not.toContain("text");
  });
});

describe("FRED observations", () => {
  it("reads values as numbers and '.' as missing", () => {
    expect(parseFred({ observations: [{ date: "2026-10-01", value: "4.4", realtime_start: "2026-11-06" }, { date: "2026-11-01", value: ".", realtime_start: "2026-12-05" }] })).toEqual([
      { date: "2026-10-01", value: 4.4, realtimeStart: "2026-11-06" },
      { date: "2026-11-01", value: null, realtimeStart: "2026-12-05" },
    ]);
  });
});

describe("first-release changes from one vintage", () => {
  it("computes the change over the month and over twelve months from that vintage's levels", () => {
    const obs = [
      { date: "2025-10-01", value: 300, realtimeStart: "2026-11-13" },
      { date: "2026-09-01", value: 309, realtimeStart: "2026-11-13" },
      { date: "2026-10-01", value: 309.618, realtimeStart: "2026-11-13" },
    ];
    expect(changesFromVintage(obs, "2026-10")).toEqual({ pch: 0.2, pc1: 3.206 });
    expect(changesFromVintage(obs.slice(1), "2026-10").pc1).toBeNull();
  });
});
