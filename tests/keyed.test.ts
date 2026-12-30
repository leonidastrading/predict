import { describe, expect, it } from "vitest";
import {
  billPage,
  congressOn,
  jsonOrPageText,
  keyFor,
  parseBeaGdp,
  parseBills,
  parseCdoData,
  parseEia,
  parseMarts,
  parseMetaculus,
  parseOdds,
  parseOpinions,
  parseSports,
  parseYouTube,
  pickCdoStation,
  retailChanges,
  scrubKeys,
  youTubeRefs,
} from "@/sources/keyed";
import { isDue, KEYED_ORDER, KEYED_RULES, runOrder } from "@/jobs/keyed";

// Response shapes follow each service's documentation (read 2026-12-01).

describe("keys", () => {
  it("reads a key from its variable, without quotes, and never leaks it in a message", () => {
    const env = { BEA_API_KEY: ' "ABCDEF-123456" ', EIA_API_KEY: "zzzzzzzzzz" };
    expect(keyFor("bea", env)).toBe("ABCDEF-123456");
    expect(keyFor("census", env)).toBeNull();
    expect(scrubKeys("HTTP 403 from x: bad key ABCDEF-123456 and zzzzzzzzzz", env)).toBe("HTTP 403 from x: bad key [key] and [key]");
  });
});

describe("Metaculus", () => {
  it("reads the community chance of a binary question from forecast_values, and null when withheld", () => {
    const qs = parseMetaculus({
      results: [
        { id: 101, title: "Post", question: { id: 7, title: "Will X happen by 2027?", type: "binary", scheduled_close_time: "2026-12-31T00:00:00Z", aggregations: { recency_weighted: { latest: { forecast_values: [0.3, 0.7], centers: [0.7], forecaster_count: 120 } } } } },
        { id: 102, question: { id: 8, title: "Will Y?", type: "binary", aggregations: { recency_weighted: { latest: null } } } },
        { id: 103, question: { id: 9, title: "How many Z?", type: "numeric" } },
      ],
    });
    expect(qs).toHaveLength(2);
    expect(qs[0]).toMatchObject({ id: "metaculus:101", p: 0.7, forecasters: 120, url: "https://www.metaculus.com/questions/101/" });
    expect(qs[1]!.p).toBeNull();
  });
});

describe("BEA", () => {
  it("takes line 1 of table T10101 by quarter and strips commas", () => {
    const rows = parseBeaGdp({
      BEAAPI: {
        Results: {
          Data: [
            { LineNumber: "1", LineDescription: "Gross domestic product", TimePeriod: "2026Q3", DataValue: "3.1" },
            { LineNumber: "1", LineDescription: "Gross domestic product", TimePeriod: "2026Q2", DataValue: "1,2" },
            { LineNumber: "2", LineDescription: "Personal consumption expenditures", TimePeriod: "2026Q3", DataValue: "2.5" },
          ],
        },
      },
    });
    expect(rows.map((r) => [r.quarter, r.value])).toEqual([["2026Q2", 12], ["2026Q3", 3.1]]);
  });
  it("turns a BEA error reply into an error", () => {
    expect(() => parseBeaGdp({ BEAAPI: { Results: { Error: { APIErrorCode: "3", APIErrorDescription: "Invalid UserID" } } } })).toThrow(/Invalid UserID/);
  });
});

describe("Census retail", () => {
  const table = [
    ["cell_value", "time_slot_id", "error_data", "category_code", "data_type_code", "seasonally_adj", "time"],
    ["700000", "0", "no", "44X72", "SM", "yes", "2026-08"],
    ["707000", "0", "no", "44X72", "SM", "yes", "2026-09"],
    ["0.4", "0", "no", "44X72", "MPCSM", "yes", "2026-09"],
    ["120,000", "0", "no", "441", "SM", "yes", "2026-09"],
  ];
  it("reads the table by its header row and works out the monthly change of the total", () => {
    const rows = parseMarts(table);
    expect(rows).toHaveLength(4);
    expect(rows[3]!.value).toBe(120000);
    expect(retailChanges(rows)).toEqual([
      { month: "2026-08", level: 700000, pch: null, published: null, fromLevels: null },
      // Census's own published change (0.4) is the figure used; the change from the levels (1) is kept as a check.
      { month: "2026-09", level: 707000, pch: 0.4, published: 0.4, fromLevels: 1 },
    ]);
  });
  it("quotes the page Census sends instead of data", () => {
    expect(() => jsonOrPageText('<html style="x"><head><style>p{}</style><title>Invalid Key</title></head><body><p>A valid key must be included.</p></body></html>', "Census")).toThrow('Census answered with a web page instead of data: "Invalid Key A valid key must be included."');
    expect(jsonOrPageText('[["a"]]', "Census")).toEqual([["a"]]);
  });
  it("says which columns it lacked", () => {
    expect(() => parseMarts([["cell_value"], ["1"]])).toThrow(/lacks expected columns/);
  });
});

describe("EIA", () => {
  it("reads period and string values", () => {
    const rows = parseEia({ response: { data: [{ period: "2026-11-24", value: "3.071", units: "$/GAL", "series-description": "U.S. Regular All Formulations Retail Gasoline Prices (Dollars per Gallon)" }, { period: "2026-11-17", value: null }] } });
    expect(rows).toEqual([{ period: "2026-11-24", value: 3.071, units: "$/GAL", description: "U.S. Regular All Formulations Retail Gasoline Prices (Dollars per Gallon)" }]);
  });
});

describe("NOAA", () => {
  it("prefers the airport's first-order station that still reports, nearest first", () => {
    const now = new Date("2026-12-01T00:00:00Z");
    const pick = pickCdoStation(
      [
        { id: "GHCND:US1NYNY0001", name: "volunteer", lat: 40.78, lon: -73.97, maxdate: "2026-11-30", coverage: 1 },
        { id: "GHCND:USW00094728", name: "NY CITY CENTRAL PARK", lat: 40.779, lon: -73.969, maxdate: "2026-11-29", coverage: 1 },
        { id: "GHCND:USW00000001", name: "closed", lat: 40.78, lon: -73.97, maxdate: "2001-01-01", coverage: 1 },
      ],
      40.78,
      -73.97,
      now,
    );
    expect(pick?.id).toBe("GHCND:USW00094728");
  });
  it("reads daily highs and lows", () => {
    const rows = parseCdoData({ results: [{ date: "2026-11-29T00:00:00", datatype: "TMAX", value: 48, attributes: ",,W,2400" }, { date: "2026-11-29T00:00:00", datatype: "PRCP", value: 0.1 }, { date: "2026-11-29T00:00:00", datatype: "TMIN", value: 35 }] });
    expect(rows.map((r) => [r.day, r.kind, r.value])).toEqual([["2026-11-29", "tmax", 48], ["2026-11-29", "tmin", 35]]);
  });
});

describe("Congress.gov", () => {
  it("reads bills and links each to its public page", () => {
    const bills = parseBills({ bills: [{ congress: 119, type: "HR", number: "1", title: "A bill", latestAction: { actionDate: "2026-11-30", text: "Passed House." }, updateDate: "2026-11-30" }] });
    expect(bills[0]).toMatchObject({ id: "119-hr-1", action: "Passed House." });
    expect(billPage("119-hr-1")).toBe("https://www.congress.gov/bill/119th-congress/house-bill/1");
    expect(congressOn(new Date("2026-12-01T00:00:00Z"))).toBe(119);
    expect(congressOn(new Date("2027-01-02T00:00:00Z"))).toBe(119);
    expect(congressOn(new Date("2027-01-04T00:00:00Z"))).toBe(120);
    expect(billPage("121-s-5")).toBe("https://www.congress.gov/bill/121st-congress/senate-bill/5");
  });
});

describe("CourtListener", () => {
  it("reads opinions with full links", () => {
    const ops = parseOpinions({ results: [{ caseName: "Foo v. Bar", dateFiled: "2026-11-20", court: "Supreme Court of the United States", absolute_url: "/opinion/1/foo-v-bar/", docketNumber: "25-100" }] });
    expect(ops[0]).toEqual({ caseName: "Foo v. Bar", dateFiled: "2026-11-20", court: "Supreme Court of the United States", url: "https://www.courtlistener.com/opinion/1/foo-v-bar/", docket: "25-100" });
  });
});

describe("YouTube", () => {
  it("finds videos and channels named in market rules", () => {
    const r = youTubeRefs("Resolves on views of https://www.youtube.com/watch?v=dQw4w9WgXcQ and https://youtu.be/abcdefghijk, channel https://www.youtube.com/@MrBeast and https://www.youtube.com/channel/UCX6OQ3DkcsbYNE6H8uQQuVA");
    expect(r.videos).toEqual(["dQw4w9WgXcQ", "abcdefghijk"]);
    expect(r.handles).toEqual(["MrBeast"]);
    expect(r.channels).toEqual(["UCX6OQ3DkcsbYNE6H8uQQuVA"]);
  });
  it("reads counts given as strings", () => {
    const s = parseYouTube("video", { items: [{ id: "dQw4w9WgXcQ", snippet: { title: "T", publishedAt: "2009-10-25T06:57:33Z" }, statistics: { viewCount: "1600000000", likeCount: "18000000" } }] });
    expect(s[0]).toMatchObject({ views: 1.6e9, likes: 1.8e7, subscribers: null });
  });
});

describe("The Odds API", () => {
  it("lists sports in season", () => {
    expect(parseSports([{ key: "basketball_nba", title: "NBA", active: true }, { key: "baseball_mlb", active: false }]).filter((s) => s.active).map((s) => s.key)).toEqual(["basketball_nba"]);
  });
  it("takes the margin out of each book's prices and averages across books", () => {
    const games = parseOdds([
      {
        id: "g1",
        sport_key: "basketball_nba",
        commence_time: "2026-12-02T00:00:00Z",
        home_team: "Home",
        away_team: "Away",
        bookmakers: [
          { key: "a", markets: [{ key: "h2h", outcomes: [{ name: "Home", price: 1.5 }, { name: "Away", price: 2.6 }] }] },
          { key: "b", markets: [{ key: "h2h", outcomes: [{ name: "Home", price: 1.6 }, { name: "Away", price: 2.4 }] }] },
        ],
      },
    ]);
    // Book a: 0.6667 / (0.6667 + 0.3846) = 0.6341; book b: 0.625 / (0.625 + 0.4167) = 0.6. Average 0.6171.
    expect(games[0]!.books).toBe(2);
    expect(games[0]!.probs.Home).toBeCloseTo(0.6171, 3);
    expect(games[0]!.probs.Home! + games[0]!.probs.Away!).toBeCloseTo(1, 3);
  });
});

describe("schedule", () => {
  it("waits a full interval after success and an hour after a failure", () => {
    const now = Date.parse("2026-12-01T12:00:00Z");
    const h = 3600_000;
    expect(isDue(undefined, 6, now)).toBe(true);
    expect(isDue({ lastTriedAt: now - 2 * h }, KEYED_RULES.everyHours.bea, now)).toBe(false);
    expect(isDue({ lastTriedAt: now - 2 * h, failed: true }, KEYED_RULES.everyHours.bea, now)).toBe(true);
    // The next hourly run retries even when it starts a few seconds short of an hour later.
    expect(isDue({ lastTriedAt: now - h + 10_000, failed: true }, KEYED_RULES.everyHours.bea, now)).toBe(true);
    expect(isDue({ lastTriedAt: now - 7 * h }, KEYED_RULES.everyHours.bea, now)).toBe(true);
  });
});

describe("the order the keyed sources take their turns", () => {
  it("is longest-waiting first, with one that was cut off last run after all others", () => {
    const at = Object.fromEntries(KEYED_ORDER.map((s, i) => [s, { lastTriedAt: 1000 - i }]));
    expect(runOrder({})).toEqual(KEYED_ORDER);
    expect(runOrder(at)).toEqual([...KEYED_ORDER].reverse());
    // A cut-off service has no last try (so it is due), which must not put it first.
    const order = runOrder({ ...at, youtube: { lastTriedAt: undefined, cutOff: true } });
    expect(order[order.length - 1]).toBe("youtube");
    expect(order).toHaveLength(KEYED_ORDER.length);
    expect(runOrder({ ...at, youtube: { lastTriedAt: undefined, cutOff: false } })[0]).toBe("youtube");
  });
});
