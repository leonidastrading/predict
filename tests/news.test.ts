import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

// The news reaction desk and the sentiment log, against a real Postgres, real
// feed responses saved on 2026-12-01, and stand-ins for the AI model and the
// venues (no network, no spend).
process.env.DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? "postgres://predict:predict@localhost:5432/predict_test";

const { closePool, ensureMigrated, getPool, q, resetForTests } = await import("@/lib/db");
const { saveCatalogue, saveSnapshots } = await import("@/lib/store");
const { DEFAULT_SETTINGS, setSetting } = await import("@/lib/settings");
const { aiStructured, groupCapUsd, setAiBackendForTests, spentOn } = await import("@/lib/ai");
const { buildLedger } = await import("@/lib/ledger");
const { polyusFeeTerms } = await import("@/rules/fees");
const { rulesManifest } = await import("@/rules/version");
const { decodeEntities, parseFeed, plainText } = await import("@/sources/rss");
const { parseStream } = await import("@/sources/stocktwits");
const { matchNews } = await import("@/desks/news/match");
const { NEWS_FEEDS, NEWS_RULES, shiftedProb } = await import("@/desks/news/rules");
const { NEWS_FINAL_PROMPT_VERSION, NewsFinalSchema, newsFinalText, newsTriageText } = await import("@/desks/news/prompts");
const { isFresh, newsQueueCounts, priceAt, recentNewsChecks, runNewsFinal, runNewsTriage, saveFeedItems, uniqueHeadlines } = await import("@/desks/news/desk");
const { setLiveReaderForTests } = await import("@/desks/single");
import type { AiBackend, StructuredRequest, StructuredResponse } from "@/lib/ai";
import type { LiveBooks, Target } from "@/desks/single";
import type { CatalogueRecord, Snapshot } from "@/venues/types";
import { z } from "zod";

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

beforeAll(async () => {
  await resetForTests();
  await ensureMigrated();
});
beforeEach(async () => {
  await getPool().query(
    `TRUNCATE news_checks, news_queue, news_items, call_notes, calls, rule_versions, ai_usage, forecasts, actuals, snapshot_passes,
       settings, settings_log, source_health, source_events, job_state, job_runs, markets, market_versions, price_snapshots,
       resolutions, series_versions, event_fee_changes RESTART IDENTITY CASCADE`,
  );
  setAiBackendForTests(null);
  setLiveReaderForTests(null);
});
afterAll(async () => {
  setAiBackendForTests(null);
  setLiveReaderForTests(null);
  await closePool();
});

describe("reading public news feeds", () => {
  it("reads headline, summary, link and time from each feed as it is really served", () => {
    const fed = parseFeed(fixture("rss-fed.xml"));
    expect(fed).toHaveLength(3);
    expect(fed[2]).toEqual({
      key: "https://www.federalreserve.gov/newsevents/pressreleases/monetary20261124a.htm",
      title: "Minutes of the Board's discount rate meetings on October 19 and October 28, 2026",
      summary: null, // the feed repeats the title as its description
      url: "https://www.federalreserve.gov/newsevents/pressreleases/monetary20261124a.htm",
      publishedAt: new Date("2026-11-24T19:00:00Z"),
    });
    const bbc = parseFeed(fixture("rss-bbc.xml"));
    expect(bbc[0]!.title).toBe("How gaming chip maker Nvidia became an AI giant worth trillions – in charts");
    expect(bbc[0]!.url).toBe("https://www.bbc.co.uk/news/articles/cmlywr43871do?at_medium=RSS&at_campaign=rss");
    expect(bbc[0]!.key).toBe("https://www.bbc.co.uk/news/articles/cmlywr43871do#0");
    const npr = parseFeed(fixture("rss-npr.xml"));
    // A feed time with its own offset is read as the same instant.
    expect(npr[0]!.publishedAt!.toISOString()).toBe("2026-11-30T23:05:14.000Z");
    expect(npr[0]!.summary).toMatch(/^Democrats in Texas won races for governor/);
    // Markup escaped inside a description is removed, and long text is shortened.
    for (const item of [...parseFeed(fixture("rss-guardian.xml")), ...parseFeed(fixture("rss-whitehouse.xml"))]) {
      expect(item.title).not.toMatch(/[<>]|&[a-z#0-9]+;/);
      expect(item.summary ?? "").not.toMatch(/<[a-z/]/i);
      expect((item.summary ?? "").length).toBeLessThanOrEqual(401);
      expect(item.publishedAt).toBeInstanceOf(Date);
      expect(item.url).toMatch(/^https:\/\//);
    }
    expect(() => parseFeed("<html><body>Blocked</body></html>")).toThrow(/not an RSS document/);
    expect(parseFeed('<rss version="2.0"><channel></channel></rss>')).toEqual([]);
  });

  it("decodes entities and strips markup", () => {
    expect(decodeEntities("Board&#39;s &amp; Co &lt;b&gt; &#x2019; &nbsp;x &unknown;")).toBe("Board's & Co <b> ’  x &unknown;");
    expect(plainText("<![CDATA[<p>Hello&nbsp;<a href='x'>world</a></p>]]>")).toBe("Hello world");
    expect(plainText("&lt;p&gt;This live blog is now closed.&lt;/p&gt;")).toBe("This live blog is now closed.");
  });

  it("every feed in the list is an https address with its own key", () => {
    expect(new Set(NEWS_FEEDS.map((f) => f.key)).size).toBe(NEWS_FEEDS.length);
    for (const f of NEWS_FEEDS) expect(f.url).toMatch(/^https:\/\//);
  });

  it("stores a headline once, with the moment it was first seen, and never changes it", async () => {
    const items = parseFeed(fixture("rss-fed.xml"));
    expect(await saveFeedItems("fed.press", items)).toHaveLength(3);
    expect(await saveFeedItems("fed.press", items)).toHaveLength(0);
    await expect(getPool().query("UPDATE news_items SET title = 'x'")).rejects.toThrow(/append-only/);
    await expect(getPool().query("DELETE FROM news_items")).rejects.toThrow(/append-only/);
  });

  it("treats a headline as fresh only when the feed's own time is close to when it was first seen", () => {
    const seen = new Date("2026-12-01T15:00:00Z");
    expect(isFresh(new Date("2026-12-01T14:40:00Z"), seen)).toBe(true);
    expect(isFresh(new Date("2026-12-01T15:03:00Z"), seen)).toBe(true); // clocks differ a little
    expect(isFresh(new Date("2026-12-01T13:00:00Z"), seen)).toBe(false); // an old item on a first read of the feed
    expect(isFresh(new Date("2026-12-01T16:00:00Z"), seen)).toBe(false);
    expect(isFresh(null, seen)).toBe(false);
  });
});

describe("the same headline from two feeds", () => {
  it("is shown to the careful reading once, newest copy kept", () => {
    const rows = [
      { id: 1, n_title: "Nvidia CEO Jensen Huang's week on Capitol Hill kicks off with closed-door hearing" },
      { id: 2, n_title: "Senate Democrats to pick their leader" },
      { id: 3, n_title: "Nvidia CEO Jensen Huang’s week on Capitol Hill kicks off with closed-door hearing" },
    ];
    expect(uniqueHeadlines(rows).map((r) => r.id)).toEqual([1, 2]);
  });
});

describe("which markets a headline is shown against", () => {
  // A small watched list: the target market among others that share common words.
  const markets = [
    { key: "kalshi|FDA", text: "Will Kyle Diamantas be out as Acting FDA Commissioner before 2027? Kyle Diamantas" },
    { key: "kalshi|TIME-DT", text: "Will Donald Trump be Time Person of the Year in 2026? Donald Trump" },
    { key: "kalshi|QUAKE", text: "Will there be an at least 8 magnitude earthquake in California before 2027? Before 2027" },
    ...Array.from({ length: 40 }, (_, i) => ({ key: `kalshi|FILL-${i}`, text: `Will candidate number ${i} win the 2028 primary in state ${i}? Before 2027 Donald Trump` })),
  ];
  it("pairs a headline with a market when it covers enough of the market's rarer words", () => {
    const out = matchNews(
      [
        { id: 1, text: "Former RFK Jr adviser Sara Brenner named acting FDA commissioner, replacing Kyle Diamantas" },
        { id: 2, text: "Gas Prices Plunge Ahead of Thanksgiving, Just as President Donald Trump Predicted" },
        { id: 3, text: "Magnitude 6.8 quake shakes southern Mexico a day after major Alaska tremor" },
      ],
      markets,
    );
    expect(out.map((c) => [c.newsId, c.marketKey])).toEqual([[1, "kalshi|FDA"]]);
    expect(out[0]!.shared).toEqual(expect.arrayContaining(["fda", "commissioner", "kyle"]));
    expect(out[0]!.score).toBeGreaterThanOrEqual(NEWS_RULES.minCover);
  });
});

describe("from a reading to a probability", () => {
  it("moves the market's own earlier price by a fixed step, never by a guessed number", () => {
    expect(shiftedProb(0.5, "none")).toBe(0.5);
    expect(shiftedProb(0.5, "lean_yes")).toBeCloseTo(1 / (1 + Math.exp(-0.6)), 6);
    expect(shiftedProb(0.5, "lean_no")).toBeCloseTo(1 - 1 / (1 + Math.exp(-0.6)), 6);
    expect(shiftedProb(0.2, "strong_yes")).toBeCloseTo(1 / (1 + Math.exp(-(Math.log(0.25) + 1.5))), 6);
    expect(shiftedProb(0.2, "settles_yes")).toBe(0.97);
    expect(shiftedProb(0.9, "settles_no")).toBe(0.03);
    // A step never reaches certainty.
    expect(shiftedProb(0.99, "strong_yes")).toBe(NEWS_RULES.probCeil);
    expect(shiftedProb(0.001, "strong_no")).toBe(NEWS_RULES.probFloor);
    const m = rulesManifest();
    expect(m.desks.news.rules.shiftLogOdds).toEqual(NEWS_RULES.shiftLogOdds);
    expect(Object.keys(m.prompts)).toEqual(expect.arrayContaining(["news.triage", "news.final", "gap.triage", "gap.final"]));
  });

  it("shows the model the rules word for word, the price from before the news, and each headline's first-seen time", () => {
    const text = newsFinalText(
      { title: "Will X be out as Commissioner before 2027?", subtitle: "X", rulesPrimary: "If X leaves or announces a departure before Jan 1, 2027, the market resolves to Yes.", rulesSecondary: null, closeTime: "2027-01-01T05:00:00.000Z" },
      0.2,
      [{ title: "Y named acting commissioner", summary: "Replaces X.", feedName: "NPR News", firstSeenAt: "2026-12-01T15:00:00.000Z" }],
    );
    expect(text).toContain("If X leaves or announces a departure before Jan 1, 2027, the market resolves to Yes.");
    expect(text).toContain("about 20 cents");
    expect(text).toContain("[1] NPR News, first seen 2026-12-01T15:00:00.000Z: Y named acting commissioner");
    expect(newsTriageText([{ headline: { title: "H", summary: null, feedName: "BBC News", firstSeenAt: "t" }, market: { title: "M", subtitle: null, rulesPrimary: "R", rulesSecondary: null, closeTime: null } }])).toContain("[1] HEADLINE (BBC News): H");
    expect(NewsFinalSchema.safeParse({ is_new: true, is_new_why: "a", effect: "lean_yes", driver: 1, why: "b" }).success).toBe(true);
  });
});

// ---- the desk end to end ----

const policy = DEFAULT_SETTINGS.mi_policy;
const MARKET: CatalogueRecord = {
  venue: "polyus", marketId: "fda-out-2026", eventId: null, seriesId: null, title: "Kyle Diamantas out as Acting FDA Commissioner?: By December 31, 2026",
  subtitle: null, rulesPrimary: "Resolves Yes if Kyle Diamantas ceases to be Acting FDA Commissioner by December 31, 2026.", rulesSecondary: null,
  settlementSources: null, contractTermsUrl: null, venueCategory: "politics", openTime: null, closeTime: "2036-01-01T00:00:00Z",
  expectedResolveTime: null, latestResolveTime: null, status: "MARKET_STATUS_OPEN",
  feeSchedule: { model: "quadratic", venueFeeType: "theta", coefficient: 0.11, multiplier: null, source: "test" }, url: null, raw: {},
};
const T: Target = { venue: "polyus", marketId: MARKET.marketId };
const snap = (bid: number, ask: number, readAt: Date, source: "book" | "list" = "book"): Snapshot => ({
  venue: "polyus", marketId: MARKET.marketId, readAt, source, yesBid: bid, yesAsk: ask, noBid: 1 - ask, noAsk: 1 - bid, lastPrice: bid,
  yesBidSize: 500, yesAskSize: 500, yesBids: [[bid, 500]], yesAsks: [[ask, 500]], volume: 1000, volume24h: 100, openInterest: 10, status: "open",
});
type Script = (req: StructuredRequest<unknown>) => Partial<StructuredResponse<unknown>> | Error;
function fakeAi(script: Script) {
  const seen: StructuredRequest<unknown>[] = [];
  const backend: AiBackend = {
    async structured<X>(req: StructuredRequest<X>): Promise<StructuredResponse<X>> {
      seen.push(req as StructuredRequest<unknown>);
      const r = script(req as StructuredRequest<unknown>);
      if (r instanceof Error) throw r;
      return { parsed: null, modelServed: req.model, stopReason: "end_turn", usage: { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0 }, ...r } as StructuredResponse<X>;
    },
  };
  setAiBackendForTests(backend);
  return seen;
}
const isTriage = (req: StructuredRequest<unknown>) => req.system.includes("A text search has paired news headlines");

describe("the news reaction desk", () => {
  // The headline came out at 3:00 PM UTC; the market stood at 20 cents before it.
  const OUT = new Date("2026-12-01T15:00:00Z");
  let clock = new Date(OUT.getTime() + 10 * 60_000);
  const live = (bid: number, ask: number) =>
    setLiveReaderForTests(async (targets) => {
      const out: LiveBooks = { books: new Map(), fees: new Map(), errors: [] };
      for (const t of targets) {
        out.books.set(`${t.venue}|${t.marketId}`, snap(bid, ask, new Date(clock.getTime() - 1000)));
        out.fees.set(`${t.venue}|${t.marketId}`, polyusFeeTerms(0.11));
      }
      return out;
    });

  /** A watched market with a price from before the news, and one fresh headline queued against it. */
  async function seed(opts: { stage?: "triage" | "final"; priceBefore?: boolean } = {}) {
    await saveCatalogue([MARKET], policy);
    await getPool().query("UPDATE markets SET watched = true");
    if (opts.priceBefore !== false) await saveSnapshots([snap(0.19, 0.21, new Date(OUT.getTime() - 5 * 60_000))]);
    const [n] = await saveFeedItems("npr.news", [
      { key: "story-1", title: "Sara Brenner named acting FDA commissioner, replacing Kyle Diamantas", summary: "The White House announced the change on Tuesday.", url: "https://example.org/story-1", publishedAt: OUT },
    ]);
    await getPool().query("ALTER TABLE news_items DISABLE TRIGGER news_items_append_only");
    await getPool().query("UPDATE news_items SET first_seen_at = $1", [new Date(OUT.getTime() + 2 * 60_000)]);
    await getPool().query("ALTER TABLE news_items ENABLE TRIGGER news_items_append_only");
    await getPool().query("INSERT INTO news_queue (news_id, venue, market_id, stage, score) VALUES ($1, 'polyus', $2, $3, 0.61)", [n!.id, MARKET.marketId, opts.stage ?? "triage"]);
    return Number(n!.id);
  }
  const final = (at = clock) => {
    clock = at;
    return runNewsFinal({}, () => true, 6, () => at);
  };
  const reading = (over: Record<string, unknown> = {}) => ({ parsed: { is_new: true, is_new_why: "A named successor is a new development.", effect: "strong_yes", driver: 1, why: "The rules settle on his leaving the post, and a successor has been named.", ...over } });

  it("the cheap first pass rules out coincidences with a reason and passes on what bears directly", async () => {
    await seed();
    const seen = fakeAi(() => ({ parsed: { pairs: [{ number: 1, bears_on: "related", reason: "Background on the agency, nothing about his post." }] } }));
    const t = await runNewsTriage(() => true);
    expect(t).toMatchObject({ asked: 1, checked: 1, passedOn: 0 });
    expect(seen[0]!.user).toContain("Sara Brenner named acting FDA commissioner");
    expect(seen[0]!.useFallbacks).toBe(false);
    expect(await newsQueueCounts()).toEqual({ triage: 0, final: 0, failing: 0 });
    const [c] = await recentNewsChecks(10, false);
    expect(c).toMatchObject({ stage: "triage", bearsOn: "related", reason: "Background on the agency, nothing about his post.", outcome: "ruled out by the first pass", callId: null });

    // A "direct" answer, or no answer at all for a pair, goes on to the careful reading.
    await getPool().query("TRUNCATE news_checks RESTART IDENTITY");
    await getPool().query("INSERT INTO news_queue (news_id, venue, market_id, stage, score) VALUES (1, 'polyus', $1, 'triage', 0.61)", [MARKET.marketId]);
    fakeAi(() => ({ parsed: { pairs: [] } }));
    expect(await runNewsTriage(() => true)).toMatchObject({ passedOn: 1, checked: 0 });
    expect(await newsQueueCounts()).toMatchObject({ triage: 0, final: 1 });
  });

  it("makes a call when fresh news moves our estimate well past the live price, and logs the price then and the gap", async () => {
    const newsId = await seed({ stage: "final" });
    live(0.24, 0.26); // ten minutes on, the market has moved a little
    const seen = fakeAi(() => reading());
    const out = await final(new Date(OUT.getTime() + 10 * 60_000));
    expect(out).toMatchObject({ asked: 1, checked: 1, calls: 1 });
    // The model was told the price from before the news, not the price now.
    expect(seen[0]!.user).toContain("about 20 cents");
    expect(seen[0]!.useFallbacks).toBe(true);

    const expected = shiftedProb(0.2, "strong_yes");
    const l = await buildLedger();
    expect(l.calls).toHaveLength(1);
    const c = l.calls[0]!;
    expect(c).toMatchObject({ desk: "news", side: "yes", yesBid: 0.24, yesAsk: 0.26, aiModel: "claude-opus-5-5", promptVersion: NEWS_FINAL_PROMPT_VERSION });
    expect(c.ourProbYes).toBeCloseTo(expected, 3);
    expect(c.reasons).toMatch(/^News: "Sara Brenner named acting FDA commissioner, replacing Kyle Diamantas" \(NPR News\)\./);
    expect(c.reasons).toMatch(/points strongly toward YES/);
    expect(c.reasons).toMatch(/Just before the headline came out the market had YES at about 20 cents/);
    expect(c.reasons).toMatch(/does not guess a number from a headline/);
    expect(c.reasons).not.toContain("~");
    expect(c.sources[0]).toMatchObject({ title: "NPR News: Sara Brenner named acting FDA commissioner, replacing Kyle Diamantas", url: "https://example.org/story-1" });
    for (const s of c.sources) expect(new Date(s.firstSeenAt).getTime()).toBeLessThanOrEqual(c.madeAt.getTime());
    expect(c.extra).toMatchObject({ newsIds: [newsId], driverNewsId: newsId, effect: "strong_yes", priceThen: 0.2, minutesSinceFirstSeen: 8 });

    const [check] = await recentNewsChecks();
    expect(check).toMatchObject({ stage: "final", bearsOn: "direct", effect: "strong_yes", priceThen: 0.2, outcome: "call made", callId: c.id });
    expect(check!.ourProbYes).toBeCloseTo(expected, 3);
    expect(check!.gap).toBeCloseTo(expected - 0.2, 3);
    expect(await newsQueueCounts()).toEqual({ triage: 0, final: 0, failing: 0 });
    await expect(getPool().query("UPDATE news_checks SET outcome = 'x'")).rejects.toThrow(/append-only/);
  });

  it("logs the reading but makes no call when the news is not new, changes nothing, is read too late, or is already in the price", async () => {
    await seed({ stage: "final" });
    live(0.24, 0.26);
    fakeAi(() => reading({ is_new: false, effect: "strong_yes", is_new_why: "An opinion piece." }));
    expect((await final(new Date(OUT.getTime() + 10 * 60_000))).noCall).toEqual({ "not new information": 1 });
    let [c] = await recentNewsChecks();
    // Not new means no effect, whatever effect the model named: the code decides, not the label.
    expect(c).toMatchObject({ effect: "none", outcome: "not new information", callId: null, priceThen: 0.2 });
    expect(c!.gap).toBeCloseTo(0, 6);

    const requeue = async () => {
      await getPool().query("TRUNCATE news_checks RESTART IDENTITY");
      await getPool().query("INSERT INTO news_queue (news_id, venue, market_id, stage, score) VALUES (1, 'polyus', $1, 'final', 0.61)", [MARKET.marketId]);
    };
    await requeue();
    fakeAi(() => reading({ effect: "none" }));
    expect((await final(new Date(OUT.getTime() + 10 * 60_000))).noCall).toEqual({ "the news does not change the picture": 1 });

    // Read three hours on (it waited for the spend cap, say): the reading is still logged, but nothing is called.
    await requeue();
    fakeAi(() => reading());
    expect((await final(new Date(OUT.getTime() + 180 * 60_000))).noCall).toEqual({ "read too late to act on": 1 });
    [c] = await recentNewsChecks();
    expect(c).toMatchObject({ effect: "strong_yes", outcome: "read too late to act on", callId: null });
    expect(c!.gap).toBeGreaterThan(0.2);

    // The market has already moved past our estimate: no edge is left.
    await requeue();
    live(0.6, 0.62);
    fakeAi(() => reading());
    expect((await final(new Date(OUT.getTime() + 10 * 60_000))).noCall).toEqual({ "our estimate is inside the market's price once fees are counted": 1 });
    expect((await buildLedger()).calls).toHaveLength(0);
  });

  it("does not move a price it never had: with no price from before the news it logs that and asks nothing", async () => {
    await seed({ stage: "final", priceBefore: false });
    await saveSnapshots([snap(0.4, 0.42, new Date(OUT.getTime() + 60_000))]); // only a price from after the news
    const seen = fakeAi(() => reading());
    const out = await final(new Date(OUT.getTime() + 10 * 60_000));
    expect(seen).toHaveLength(0);
    expect(out.noCall).toEqual({ "no price from before the news": 1 });
    expect((await recentNewsChecks())[0]).toMatchObject({ outcome: "no price from before the news", priceThen: null, ourProbYes: null });
    expect(await priceAt("polyus", MARKET.marketId, OUT)).toBeNull();
    expect((await priceAt("polyus", MARKET.marketId, new Date(OUT.getTime() + 120_000)))!.mid).toBe(0.41);
  });

  it("reads all waiting headlines for a market together, and one market at most once in half an hour", async () => {
    await seed({ stage: "final" });
    /** Another feed's headline on the same story, first seen `minutes` after the news came out. */
    const another = async (feed: string, key: string, title: string, minutes: number) => {
      const [n] = await saveFeedItems(feed, [{ key, title, summary: null, url: null, publishedAt: OUT }]);
      await getPool().query("ALTER TABLE news_items DISABLE TRIGGER news_items_append_only");
      await getPool().query("UPDATE news_items SET first_seen_at = $2 WHERE id = $1", [n!.id, new Date(OUT.getTime() + minutes * 60_000)]);
      await getPool().query("ALTER TABLE news_items ENABLE TRIGGER news_items_append_only");
      await getPool().query("INSERT INTO news_queue (news_id, venue, market_id, stage, score) VALUES ($1, 'polyus', $2, 'final', 0.5)", [n!.id, MARKET.marketId]);
    };
    await another("bbc.top", "story-2", "FDA chief Diamantas replaced", 4);
    live(0.24, 0.26);
    const seen = fakeAi(() => reading({ driver: 2 }));
    const out = await final(new Date(OUT.getTime() + 10 * 60_000));
    expect(seen).toHaveLength(1);
    expect(seen[0]!.user).toContain("[1] ");
    expect(seen[0]!.user).toContain("[2] ");
    expect(out.checked).toBe(2);
    const checks = await recentNewsChecks();
    expect(checks).toHaveLength(2);
    expect(checks.filter((c) => /^Read together with the headline this answer rests on/.test(c.reason))).toHaveLength(1);
    // A third headline arriving minutes later waits; it is not dropped.
    await another("nyt.home", "story-3", "Diamantas out at FDA", 12);
    expect((await final(new Date(OUT.getTime() + 15 * 60_000))).asked).toBe(0);
    expect((await newsQueueCounts()).final).toBe(1);
  });

  it("keeps work waiting when the news desk's share of the cap is used up, without touching matching's share", async () => {
    await seed({ stage: "final" });
    live(0.24, 0.26);
    await setSetting("ai", { ...DEFAULT_SETTINGS.ai, dailyCapUsd: 10, newsShare: 0 });
    const seen = fakeAi(() => reading());
    const out = await final(new Date(OUT.getTime() + 10 * 60_000));
    expect(out.stopped).toBe("cap reached");
    expect(out.stoppedMessage).toMatch(/the news desk's share of today's AI spend \(\$0\.00 of the \$10\.00 cap\) is used up/);
    expect(seen).toHaveLength(0);
    expect((await newsQueueCounts()).final).toBe(1);
    // Matching can still spend its own share.
    const ok = await aiStructured({ purpose: "gap.triage", model: "claude-haiku-5-5", system: "s", user: "u", schema: z.object({ a: z.number() }), maxTokens: 100, effort: "low", timeoutMs: 1000 });
    expect(ok.ok).toBe(true); // allowed, answered by the stand-in, and costed
    expect(seen).toHaveLength(1);
    expect(await spentOn(undefined, "gap.")).toBeGreaterThan(0);
    expect(await spentOn(undefined, "news.")).toBe(0);
    expect(groupCapUsd("news", { dailyCapUsd: 10, newsShare: 0.2 })).toBe(2);
    expect(groupCapUsd("matching", { dailyCapUsd: 10, newsShare: 0.2 })).toBe(8);
  });

  it("a failed reading stays queued with its error and is retried later", async () => {
    await seed({ stage: "final" });
    fakeAi(() => new Error("upstream timeout"));
    const out = await final(new Date(OUT.getTime() + 10 * 60_000));
    expect(out.errors).toBe(1);
    const rows = await q<{ attempts: number; last_error: string }>("SELECT attempts, last_error FROM news_queue");
    expect(rows).toEqual([{ attempts: 1, last_error: expect.stringMatching(/upstream timeout/) }]);
    fakeAi(() => reading());
    expect((await final(new Date(OUT.getTime() + 11 * 60_000))).asked).toBe(0); // not straight away
  });
});

describe("online sentiment, logged only", () => {
  it("counts the tagged messages in the stream as it is really served, and keeps no message text", () => {
    const r = parseStream("BTC.X", JSON.parse(fixture("stocktwits-btc.json")));
    expect(r).toMatchObject({ symbol: "BTC.X", messages: 30, bullish: 19, bearish: 4, untagged: 7, newestId: 670449265 });
    expect(r.bullishShare).toBeCloseTo(19 / 23, 4);
    expect(r.newestAt!.toISOString()).toBe("2026-12-01T07:09:40.000Z");
    expect(r.oldestAt!.toISOString()).toBe("2026-12-01T06:12:19.000Z");
    expect(Object.keys(r)).not.toContain("body");
    expect(parseStream("X", { response: { status: 200 }, messages: [] }).bullishShare).toBeNull();
    expect(() => parseStream("X", { response: { status: 429 } })).toThrow(/not a message stream/);
  });
});
