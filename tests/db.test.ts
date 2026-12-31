import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

// Integration tests against a real Postgres (local by default).
process.env.DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? "postgres://predict:predict@localhost:5432/predict_test";

const { closePool, ensureMigrated, getPool, q, resetForTests } = await import("@/lib/db");
const { saveCallSnapshot, saveCatalogue, saveResolution, saveSnapshots } = await import("@/lib/store");
const { addCallNote, loadCall, loadNotes, recordIdea } = await import("@/lib/calls");
const { buildLedger } = await import("@/lib/ledger");
const { kalshiFeeTerms, polyusFeeTerms } = await import("@/rules/fees");
const { paperBuy } = await import("@/rules/fill");
const { rulesVersion } = await import("@/rules/version");
const { DEFAULT_SETTINGS, getSettings, setSetting } = await import("@/lib/settings");
const { healthView, logFallback } = await import("@/lib/health");
const { runJob } = await import("@/jobs/runner");
const { nextCycle } = await import("@/jobs/catalogue");
const { pickWatchlist } = await import("@/jobs/books");
const { parsePolyCatalogue } = await import("@/venues/polyus");
const pMarkets = (await import("./fixtures/polyus-markets.json")).default as { markets: never[] };

beforeAll(async () => {
  await resetForTests();
  await ensureMigrated();
});
beforeEach(async () => {
  await getPool().query(
    "TRUNCATE call_notes, calls, rule_versions, snapshot_passes, settings, settings_log, source_health, source_events, job_state, job_runs, markets, market_versions, price_snapshots, resolutions, series_versions RESTART IDENTITY CASCADE",
  ); // TRUNCATE is not a row operation, so the append-only triggers allow it (test cleanup only).
});
afterAll(async () => {
  await closePool();
});

const policy = DEFAULT_SETTINGS.mi_policy;
const rec = () => parsePolyCatalogue(pMarkets.markets[0]!);

// ---- helpers for calls ----
const P_TERMS = polyusFeeTerms(0.11);
const K_TERMS = kalshiFeeTerms({ feeType: "quadratic", multiplier: 1 });
const bookSnap = (venue: "kalshi" | "polyus", marketId: string, readAt: Date) => ({
  venue, marketId, readAt, source: "book" as const, yesBid: 0.38, yesAsk: 0.4, noBid: 0.6, noAsk: 0.62, lastPrice: 0.39,
  yesBidSize: 200, yesAskSize: 100, yesBids: [[0.38, 200]] as [number, number][], yesAsks: [[0.4, 100], [0.46, 100]] as [number, number][],
  volume: 1000, volume24h: 100, openInterest: 50, status: "open",
});
/** A catalogued market with a logged order book, and one call on it. */
async function makeCall(over: { marketId?: string; madeAt?: Date; desk?: string; side?: "yes" | "no"; readAt?: Date } = {}) {
  const marketId = over.marketId ?? "call-mkt";
  const madeAt = over.madeAt ?? new Date("2026-12-01T15:00:00Z");
  const readAt = over.readAt ?? new Date(madeAt.getTime() - 2000);
  await saveCatalogue([{ ...rec(), marketId }], policy);
  const snapshotId = await saveCallSnapshot(bookSnap("polyus", marketId, readAt));
  const side = over.side ?? "yes";
  const fill = paperBuy(side, { yesBids: [[0.38, 200]], yesAsks: [[0.4, 100], [0.46, 100]] }, P_TERMS, { maxDollars: 100 });
  const res = await recordIdea(
    [{ desk: over.desk ?? "gap", venue: "polyus", marketId, side, ourProbYes: 0.45, snapshotId, feeTerms: P_TERMS, limitPrice: null, fill, edgeAfterFees: 0.03, reasons: "test call", sources: [], aiModel: null, promptVersion: null }],
    { madeAt },
  );
  return { ...res, snapshotId, marketId, fill };
}

describe("append-only record", () => {
  for (const table of ["market_versions", "price_snapshots", "resolutions", "source_events", "job_runs", "settings_log", "series_versions", "snapshot_passes", "calls", "call_notes", "rule_versions"]) {
    it(`${table} rejects UPDATE and DELETE`, async () => {
      const col = table === "rule_versions" ? "version" : "id";
      await expect(getPool().query(`UPDATE ${table} SET ${col} = ${col}`)).resolves.toBeDefined(); // no rows yet: no trigger fires
      // Put one row in, then try to change it.
      if (table === "market_versions") await saveCatalogue([rec()], policy);
      if (table === "price_snapshots")
        await saveSnapshots([{ venue: "polyus", marketId: "x", readAt: new Date(), source: "list", yesBid: 0.4, yesAsk: 0.5, noBid: 0.5, noAsk: 0.6, lastPrice: null, yesBidSize: null, yesAskSize: null, yesBids: null, yesAsks: null, volume: null, volume24h: null, openInterest: null, status: null }]);
      if (table === "resolutions")
        await saveResolution({ venue: "polyus", marketId: "x", outcome: "yes", settlementValue: 1, resolvedAt: null, source: "test", venueStatus: null, raw: {} });
      if (table === "source_events") await logFallback("test", "because");
      if (table === "job_runs") await runJob("t", [], async () => ({ outcome: "done", processed: 0 }));
      if (table === "settings_log") await setSetting("watch", DEFAULT_SETTINGS.watch);
      if (table === "snapshot_passes") await (await import("@/lib/store")).recordPass("kalshi", "list", new Date().toISOString(), 10, 2);
      if (table === "series_versions") await getPool().query("INSERT INTO series_versions (venue, series_id, raw, content_hash) VALUES ('kalshi','S','{}','h')");
      if (table === "calls" || table === "rule_versions") await makeCall();
      if (table === "call_notes") await addCallNote((await makeCall()).ids[0]!, "note", "checked the rules text", "owner");
      await expect(getPool().query(`UPDATE ${table} SET ${col} = ${col}`)).rejects.toThrow(/append-only/);
      await expect(getPool().query(`DELETE FROM ${table}`)).rejects.toThrow(/append-only/);
    });
  }
});

describe("catalogue versions", () => {
  it("writes a version only when catalogue content changes", async () => {
    const r = rec();
    expect(await saveCatalogue([r], policy)).toEqual({ inserted: 1, unchanged: 0 });
    expect(await saveCatalogue([r], policy)).toEqual({ inserted: 0, unchanged: 1 });
    expect(await saveCatalogue([{ ...r, closeTime: "2027-02-01T00:00:00Z" }], policy)).toEqual({ inserted: 1, unchanged: 0 });
    const v = await q("SELECT id FROM market_versions");
    expect(v).toHaveLength(2);
  });

  it("re-tags every market after the Michigan flag changes", async () => {
    const r = { ...rec(), venueCategory: "sports" };
    await saveCatalogue([r], policy);
    let [m] = await q<{ tradable_in_mi: boolean }>("SELECT tradable_in_mi FROM markets");
    expect(m?.tradable_in_mi).toBe(false);
    await saveCatalogue([r], { ...policy, blockedCategories: [], reviewedOn: "2027-01-01" });
    [m] = await q<{ tradable_in_mi: boolean }>("SELECT tradable_in_mi FROM markets");
    expect(m?.tradable_in_mi).toBe(true);
    const versions = await q<{ mi_policy: string }>("SELECT mi_policy FROM market_versions ORDER BY id");
    expect(versions.map((x) => x.mi_policy)).toEqual(["blocked=sports;reviewed=2026-11-30", "blocked=;reviewed=2027-01-01"]);
  });
});

describe("snapshots and results", () => {
  it("stores depth best-first and the read time", async () => {
    await saveCatalogue([rec()], policy);
    const readAt = new Date("2026-12-01T15:00:00Z");
    await saveSnapshots([{ venue: "polyus", marketId: rec().marketId, readAt, source: "book", yesBid: 0.3, yesAsk: 0.32, noBid: 0.68, noAsk: 0.7, lastPrice: 0.31, yesBidSize: 10, yesAskSize: 5, yesBids: [[0.3, 10], [0.29, 4]], yesAsks: [[0.32, 5]], volume: 100, volume24h: 40, openInterest: 50, status: "open" }]);
    const [s] = await q<{ yes_bids: unknown; read_at: Date; yes_ask: string }>("SELECT yes_bids, read_at, yes_ask FROM price_snapshots");
    expect(s?.yes_bids).toEqual([[0.3, 10], [0.29, 4]]);
    expect(new Date(s!.read_at).toISOString()).toBe(readAt.toISOString());
    expect(Number(s?.yes_ask)).toBe(0.32);
    const [m] = await q<{ last_volume_24h: string }>("SELECT last_volume_24h FROM markets");
    expect(Number(m?.last_volume_24h)).toBe(40);
  });

  it("writes list snapshots only when the price changes, plus a check-in", async () => {
    await saveCatalogue([rec()], policy);
    const id = rec().marketId;
    const snap = (at: string, bid: number) => ({ venue: "polyus" as const, marketId: id, readAt: new Date(at), source: "list" as const, yesBid: bid, yesAsk: 0.5, noBid: 0.5, noAsk: 1 - bid, lastPrice: null, yesBidSize: null, yesAskSize: null, yesBids: null, yesAsks: null, volume: null, volume24h: null, openInterest: null, status: "open" });
    const o = { onlyIfChanged: true, heartbeatMs: 6 * 3600_000 };
    expect(await saveSnapshots([snap("2026-12-01T10:00:00Z", 0.4)], o)).toBe(1);
    expect(await saveSnapshots([snap("2026-12-01T11:00:00Z", 0.4)], o)).toBe(0); // unchanged
    expect(await saveSnapshots([snap("2026-12-01T12:00:00Z", 0.41)], o)).toBe(1); // moved
    expect(await saveSnapshots([snap("2026-12-01T18:30:00Z", 0.41)], o)).toBe(1); // check-in after 6 hours
    expect(await saveSnapshots([snap("2026-12-01T19:00:00Z", 0.41)])).toBe(1); // forced write (used at call time)
    const [m] = await q<{ last_snapshot_at: Date }>("SELECT last_snapshot_at FROM markets");
    expect(new Date(m!.last_snapshot_at).toISOString()).toBe("2026-12-01T19:00:00.000Z");
  });

  it("logs a result once, and a later different result as a new row", async () => {
    const base = { venue: "kalshi" as const, marketId: "K1", settlementValue: null, resolvedAt: null, source: "t", venueStatus: null, raw: {} };
    expect(await saveResolution({ ...base, outcome: "disputed" })).toBe(true);
    expect(await saveResolution({ ...base, outcome: "disputed" })).toBe(false);
    expect(await saveResolution({ ...base, outcome: "yes", settlementValue: 1 })).toBe(true);
    expect(await q("SELECT 1 FROM resolutions")).toHaveLength(2);
  });
});

describe("jobs and health", () => {
  it("a crashed job marks its sources failing and Home names them", async () => {
    const crashed = await runJob("kalshi.catalogue", ["kalshi.catalogue", "kalshi.snapshots"], async () => {
      throw new Error("HTTP 429 from https://external-api.kalshi.com/trade-api/v2/events");
    });
    expect(crashed.outcome).toBe("failed");
    expect(crashed.note).toContain("429");
    const h = await healthView();
    const k = h.find((r) => r.source === "kalshi.catalogue");
    expect(k?.status).toBe("failing");
    expect(k?.down).toBe(true);
    expect(k?.last_error).toContain("429");
    const ev = await q<{ kind: string }>("SELECT kind FROM source_events WHERE source = 'kalshi.snapshots'");
    expect(ev[0]?.kind).toBe("error");
    const runs = await q<{ outcome: string }>("SELECT outcome FROM job_runs");
    expect(runs[0]?.outcome).toBe("failed");
  });

  it("a source that never reported shows as down, not silently ok", async () => {
    const h = await healthView();
    expect(h.find((r) => r.source === "polyus.books")?.down).toBe(true);
  });

  it("saves job state so the next run resumes", async () => {
    await runJob("j", [], async (ctx) => {
      await ctx.saveState({ cursor: "abc" });
      return { outcome: "partial", processed: 1 };
    });
    let seen: unknown = null;
    await runJob("j", [], async (ctx) => {
      seen = ctx.state.cursor;
      return { outcome: "done", processed: 0 };
    });
    expect(seen).toBe("abc");
  });

  it("two runs of the same job never overlap", async () => {
    let letFirstFinish!: () => void;
    const gate = new Promise<void>((r) => (letFirstFinish = r));
    let firstIsInside!: () => void;
    const inside = new Promise<void>((r) => (firstIsInside = r));
    let ran = 0;
    const first = runJob("lease-job", [], async () => {
      ran += 1;
      firstIsInside();
      await gate;
      return { outcome: "done", processed: 1 };
    });
    await inside;
    const second = await runJob("lease-job", [], async () => {
      ran += 1;
      return { outcome: "done", processed: 1 };
    });
    expect(second.outcome).toBe("skipped");
    expect(second.note).toMatch(/another run/);
    expect(ran).toBe(1);
    letFirstFinish();
    expect((await first).outcome).toBe("done");
    // The lease is released when a run ends, so the next one goes ahead.
    const third = await runJob("lease-job", [], async () => {
      ran += 1;
      return { outcome: "done", processed: 1 };
    });
    expect(third.outcome).toBe("done");
    expect(ran).toBe(2);
    const runs = await q<{ outcome: string }>("SELECT outcome FROM job_runs WHERE job = 'lease-job' ORDER BY id");
    expect(runs.map((r) => r.outcome)).toEqual(["skipped", "done", "done"]);
    // The skipped run is logged, not silent.
    expect(await q("SELECT 1 FROM source_events WHERE source = 'lease-job' AND kind = 'info'")).toHaveLength(1);
  });

  it("a lease left behind by a run that died expires on its own, and the saved place survives", async () => {
    await getPool().query(
      `INSERT INTO job_state (job, state, lease_until) VALUES ('dead', '{"cursor":"x"}', now() + interval '30 seconds')`,
    );
    expect((await runJob("dead", [], async () => ({ outcome: "done", processed: 0 }))).outcome).toBe("skipped");
    await getPool().query("UPDATE job_state SET lease_until = now() - interval '1 second' WHERE job = 'dead'");
    let seen: unknown = null;
    const r = await runJob("dead", [], async (ctx) => {
      seen = ctx.state.cursor;
      return { outcome: "done", processed: 0 };
    });
    expect(r.outcome).toBe("done");
    expect(seen).toBe("x");
  });

  it("a crashed run still releases its lease", async () => {
    await runJob("crashy", ["crashy"], async () => {
      throw new Error("boom");
    });
    const [row] = await q<{ lease_until: Date | null }>("SELECT lease_until FROM job_state WHERE job = 'crashy'");
    expect(row?.lease_until).toBeNull();
  });

  it("hourly pass: resumes an unfinished pass, waits after a finished one", () => {
    const now = new Date("2026-12-01T12:00:00Z");
    expect(nextCycle({}, now)?.cycleStartedAt).toBe(now.toISOString());
    const running = { cycleStartedAt: "2026-12-01T11:58:00Z", done: false, cursor: "c" };
    expect(nextCycle(running, now)).toBe(running);
    expect(nextCycle({ cycleStartedAt: "2026-12-01T11:30:00Z", done: true }, now)).toBeNull();
    expect(nextCycle({ cycleStartedAt: "2026-12-01T10:30:00Z", done: true }, now)?.cursor).toBeNull();
  });
});

describe("database connection", () => {
  it("asks for full certificate verification and keeps the rest of the URL", async () => {
    const { strictSslUrl } = await import("@/lib/db");
    const out = strictSslUrl("postgresql://user:p%40ss@ep-x.aws.neon.tech/db?sslmode=require&channel_binding=require");
    const u = new URL(out);
    expect(u.searchParams.get("sslmode")).toBe("verify-full");
    expect(u.searchParams.get("channel_binding")).toBe("require");
    expect(u.hostname).toBe("ep-x.aws.neon.tech");
    expect(u.username).toBe("user");
    expect(u.password).toBe("p%40ss");
    expect(u.pathname).toBe("/db");
    expect(new URL(strictSslUrl("postgresql://u:p@h.example/db")).searchParams.get("sslmode")).toBe("verify-full");
  });
});

describe("settings and watch list", () => {
  it("logs every settings change", async () => {
    await setSetting("ai", { ...DEFAULT_SETTINGS.ai, dailyCapUsd: 7 }, "test");
    expect((await getSettings()).ai.dailyCapUsd).toBe(7);
    expect(await q("SELECT 1 FROM settings_log WHERE key = 'ai'")).toHaveLength(1);
  });

  it("watches Michigan-tradable open markets and leaves sports out by default", async () => {
    const soon = new Date(Date.now() + 5 * 86400_000).toISOString();
    const a = { ...rec(), marketId: "fin-1", closeTime: soon, status: "MARKET_STATUS_OPEN" };
    const b = { ...rec(), marketId: "sport-1", closeTime: soon, status: "MARKET_STATUS_OPEN", venueCategory: "sports" };
    await saveCatalogue([a, b], policy);
    await pickWatchlist();
    const w = await q<{ market_id: string }>("SELECT market_id FROM markets WHERE watched ORDER BY market_id");
    expect(w.map((x) => x.market_id)).toEqual(["fin-1"]);
  });

  it("re-picks one venue's list without touching the other's, and keeps pinned markets", async () => {
    const soon = new Date(Date.now() + 5 * 86400_000).toISOString();
    const p = { ...rec(), marketId: "p-1", closeTime: soon, status: "MARKET_STATUS_OPEN" };
    const k = { ...rec(), venue: "kalshi" as const, marketId: "K-1", closeTime: soon, status: "active", venueCategory: "Economics" };
    await saveCatalogue([p, k], policy);
    // Kalshi markets need enough daily volume to qualify.
    await saveSnapshots([{ venue: "kalshi", marketId: "K-1", readAt: new Date(), source: "list", yesBid: 0.4, yesAsk: 0.5, noBid: 0.5, noAsk: 0.6, lastPrice: null, yesBidSize: null, yesAskSize: null, yesBids: null, yesAsks: null, volume: 900, volume24h: 500, openInterest: null, status: "active" }]);
    const watched = async () =>
      (await q<{ k: string }>("SELECT venue || '|' || market_id AS k FROM markets WHERE watched ORDER BY 1")).map((x) => x.k);

    await pickWatchlist("polyus");
    expect(await watched()).toEqual(["polyus|p-1"]);
    await pickWatchlist("kalshi");
    expect(await watched()).toEqual(["kalshi|K-1", "polyus|p-1"]);
    await pickWatchlist("polyus"); // re-picking one venue leaves the other alone
    expect(await watched()).toEqual(["kalshi|K-1", "polyus|p-1"]);

    // A market pinned for a reason (a gap pair) survives a re-pick even when it
    // no longer qualifies; an automatic one does not.
    await getPool().query("UPDATE markets SET watch_reason = 'pair' WHERE market_id = 'p-1'");
    await setSetting("watch", { ...DEFAULT_SETTINGS.watch, maxDaysToClose: 1 });
    await pickWatchlist();
    expect(await watched()).toEqual(["polyus|p-1"]);
  });

  it("keeps a market with a call on the list until it closes, even when it no longer qualifies", async () => {
    await setSetting("watch", { ...DEFAULT_SETTINGS.watch, maxDaysToClose: 1 });
    const later = new Date(Date.now() + 20 * 86400_000);
    const made = await makeCall({ marketId: "called", madeAt: new Date(Date.now() - 60_000), readAt: new Date(Date.now() - 62_000) });
    await getPool().query("UPDATE markets SET close_time = $1 WHERE market_id = $2", [later, made.marketId]);
    const watched = async () =>
      (await q<{ k: string }>("SELECT market_id || '|' || watch_reason AS k FROM markets WHERE watched ORDER BY 1")).map((x) => x.k);
    await pickWatchlist();
    expect(await watched()).toEqual(["called|call"]);
    await getPool().query("UPDATE markets SET close_time = now() - interval '1 minute' WHERE market_id = $1", [made.marketId]);
    await pickWatchlist();
    expect(await watched()).toEqual([]);
  });
});

describe("calls", () => {
  it("records the market's price at that moment, the depth shown, the fill and the rules version", async () => {
    const made = await makeCall();
    const c = (await loadCall(made.ids[0]!))!;
    expect(c).toMatchObject({ desk: "gap", venue: "polyus", side: "yes", ourProbYes: 0.45, yesBid: 0.38, yesAsk: 0.4, yesMid: 0.39, lastPrice: 0.39, fillPossible: true, exitRule: "hold to resolution", repeatOf: null });
    expect(c.snapshotReadAt.toISOString()).toBe("2026-12-01T14:59:58.000Z");
    expect(c.yesAsks).toEqual([[0.4, 100], [0.46, 100]]);
    expect(c.fillContracts).toBe(made.fill.contracts);
    expect(c.fillFee).toBeCloseTo(made.fill.fee, 6);
    expect(c.feeTerms).toMatchObject({ venue: "polyus", theta: 0.11 });
    expect(c.rulesVersion).toBe(rulesVersion());
    expect(c.category).toBe("finance");
    expect(await q("SELECT 1 FROM rule_versions")).toHaveLength(1);
    await makeCall({ marketId: "another" });
    expect(await q("SELECT 1 FROM rule_versions")).toHaveLength(1); // one row per version, not per call
  });

  it("refuses hindsight: a price or a source from after the call", async () => {
    const madeAt = new Date("2026-12-01T15:00:00Z");
    await saveCatalogue([{ ...rec(), marketId: "hs" }], policy);
    const later = await saveCallSnapshot(bookSnap("polyus", "hs", new Date("2026-12-01T15:00:01Z")));
    const before = await saveCallSnapshot(bookSnap("polyus", "hs", new Date("2026-12-01T14:59:00Z")));
    const fill = paperBuy("yes", { yesBids: [[0.38, 200]], yesAsks: [[0.4, 100], [0.46, 100]] }, P_TERMS, { maxContracts: 10 });
    const leg = { desk: "gap", venue: "polyus" as const, marketId: "hs", side: "yes" as const, ourProbYes: 0.5, feeTerms: P_TERMS, limitPrice: null, fill, edgeAfterFees: 0.05, reasons: "r", sources: [], aiModel: null, promptVersion: null };
    await expect(recordIdea([{ ...leg, snapshotId: later }], { madeAt })).rejects.toThrow(/no hindsight/);
    await expect(
      recordIdea([{ ...leg, snapshotId: before, sources: [{ title: "Late headline", url: null, firstSeenAt: "2026-12-01T15:00:30Z" }] }], { madeAt }),
    ).rejects.toThrow(/no hindsight/);
    // The database itself refuses too, whatever the code does.
    await makeCall({ marketId: "db-guard" });
    await expect(
      getPool().query(
        `INSERT INTO calls (made_at, desk, venue, market_id, market_version_id, category, tradable_in_mi, side, our_prob_yes,
           snapshot_id, snapshot_read_at, yes_bids, yes_asks, fee_terms, fill_possible, reasons, rules_version)
         SELECT made_at, desk, venue, market_id, market_version_id, category, tradable_in_mi, side, our_prob_yes,
           snapshot_id, made_at + interval '1 second', yes_bids, yes_asks, fee_terms, fill_possible, reasons, rules_version
         FROM calls LIMIT 1`,
      ),
    ).rejects.toThrow(/calls_no_hindsight/);
    expect(await q("SELECT 1 FROM calls WHERE market_id = 'hs'")).toHaveLength(0);
  });

  it("refuses a fill that the snapshot's depth cannot support", async () => {
    const madeAt = new Date("2026-12-01T15:00:00Z");
    await saveCatalogue([{ ...rec(), marketId: "depth" }], policy);
    const snapshotId = await saveCallSnapshot(bookSnap("polyus", "depth", new Date("2026-12-01T14:59:00Z")));
    const good = paperBuy("yes", { yesBids: [[0.38, 200]], yesAsks: [[0.4, 100], [0.46, 100]] }, P_TERMS, { maxContracts: 10 });
    const leg = { desk: "gap", venue: "polyus" as const, marketId: "depth", side: "yes" as const, ourProbYes: 0.5, snapshotId, feeTerms: P_TERMS, limitPrice: null, edgeAfterFees: 0.05, reasons: "r", sources: [], aiModel: null, promptVersion: null };
    const tooMany = { ...good, contracts: 500, parts: [{ price: 0.4, qty: 500 }] };
    await expect(recordIdea([{ ...leg, fill: tooMany }], { madeAt })).rejects.toThrow(/only 100 were shown/);
    const wrongPrice = { ...good, parts: [{ price: 0.3, qty: 10 }] };
    await expect(recordIdea([{ ...leg, fill: wrongPrice }], { madeAt })).rejects.toThrow(/not in the snapshot/);
    // A list snapshot has no depth, so it cannot carry a call.
    await saveSnapshots([{ ...bookSnap("polyus", "depth", new Date("2026-12-01T14:58:00Z")), source: "list", yesBids: null, yesAsks: null }]);
    const [list] = await q<{ id: string }>("SELECT id FROM price_snapshots WHERE source = 'list' AND market_id = 'depth'");
    await expect(recordIdea([{ ...leg, snapshotId: Number(list!.id), fill: good }], { madeAt })).rejects.toThrow(/order-book snapshot/);
  });

  it("marks a repeat inside the window and starts fresh after it", async () => {
    const t0 = new Date("2026-12-01T15:00:00Z");
    const first = await makeCall({ madeAt: t0 });
    const again = await makeCall({ madeAt: new Date(t0.getTime() + 5 * 60_000) });
    const stillInside = await makeCall({ madeAt: new Date(t0.getTime() + 23 * 3600_000) });
    const fresh = await makeCall({ madeAt: new Date(t0.getTime() + 25 * 3600_000) });
    const otherSide = await makeCall({ madeAt: new Date(t0.getTime() + 6 * 60_000), side: "no" });
    const otherDesk = await makeCall({ madeAt: new Date(t0.getTime() + 7 * 60_000), desk: "news" });
    const repeatOf = async (id: number) => (await loadCall(id))!.repeatOf;
    expect(await repeatOf(first.ids[0]!)).toBeNull();
    expect(await repeatOf(again.ids[0]!)).toBe(first.ids[0]);
    expect(await repeatOf(stillInside.ids[0]!)).toBe(first.ids[0]);
    expect(await repeatOf(fresh.ids[0]!)).toBeNull();
    expect(await repeatOf(otherSide.ids[0]!)).toBeNull();
    expect(await repeatOf(otherDesk.ids[0]!)).toBeNull();
    expect(again.repeat).toBe(true);
    expect(first.repeat).toBe(false);
  });

  it("writes the legs of one idea together or not at all", async () => {
    const madeAt = new Date("2026-12-01T15:00:00Z");
    await saveCatalogue([{ ...rec(), marketId: "leg-p" }, { ...rec(), venue: "kalshi" as const, marketId: "LEG-K", venueCategory: "Economics" }], policy);
    const sp = await saveCallSnapshot(bookSnap("polyus", "leg-p", new Date("2026-12-01T14:59:59Z")));
    const sk = await saveCallSnapshot(bookSnap("kalshi", "LEG-K", new Date("2026-12-01T14:59:58Z")));
    const depth = { yesBids: [[0.38, 200]] as [number, number][], yesAsks: [[0.4, 100], [0.46, 100]] as [number, number][] };
    const legK = { desk: "gap", venue: "kalshi" as const, marketId: "LEG-K", side: "yes" as const, ourProbYes: 0.45, snapshotId: sk, feeTerms: K_TERMS, limitPrice: null, fill: paperBuy("yes", depth, K_TERMS, { maxContracts: 50 }), edgeAfterFees: 0.02, reasons: "leg", sources: [], aiModel: null, promptVersion: null };
    const legP = { ...legK, venue: "polyus" as const, marketId: "leg-p", side: "no" as const, snapshotId: sp, feeTerms: P_TERMS, fill: paperBuy("no", depth, P_TERMS, { maxContracts: 50 }) };
    // The second leg points at the wrong market's snapshot: nothing is written.
    await expect(recordIdea([legK, { ...legP, snapshotId: sk }], { madeAt, groupId: "pair-x" })).rejects.toThrow(/different market/);
    expect(await q("SELECT 1 FROM calls")).toHaveLength(0);
    const ok = await recordIdea([legK, legP], { madeAt, groupId: "pair-x" });
    expect(ok.ids).toHaveLength(2);
    const rows = await q<{ group_id: string; venue: string }>("SELECT group_id, venue FROM calls ORDER BY id");
    expect(rows.map((r) => [r.group_id, r.venue])).toEqual([["pair-x", "kalshi"], ["pair-x", "polyus"]]);
  });

  it("keeps corrections as separate timestamped notes; the call itself never changes", async () => {
    const made = await makeCall();
    const id = made.ids[0]!;
    const before = await loadCall(id);
    await addCallNote(id, "correction", "The settlement source is BLS, not BEA.", "owner");
    await addCallNote(id, "note", "Checked on the venue site.", "owner");
    await expect(addCallNote(id, "note", "   ", "owner")).rejects.toThrow(/needs some text/);
    const notes = await loadNotes(id);
    expect(notes.map((n) => n.kind)).toEqual(["correction", "note"]);
    expect(await loadCall(id)).toEqual(before);
  });

  it("feeds the ledger: one call, then its published result", async () => {
    const made = await makeCall();
    let l = await buildLedger();
    expect(l.calls).toHaveLength(1);
    expect(l.calls[0]!.score.reason).toBe("not resolved yet");
    expect(l.positions[0]!.status).toBe("open");
    await saveResolution({ venue: "polyus", marketId: made.marketId, outcome: "yes", settlementValue: 1, resolvedAt: "2026-12-09T00:00:00Z", source: "test", venueStatus: null, raw: {} });
    l = await buildLedger();
    expect(l.calls[0]!.score.scored).toBe(true);
    expect(l.calls[0]!.score.brierOurs).toBeCloseTo((0.45 - 1) ** 2, 9);
    expect(l.calls[0]!.score.brierMarket).toBeCloseTo((0.39 - 1) ** 2, 9);
    const p = l.positions[0]!;
    expect(p.status).toBe("closed");
    expect(p.pnl).toBeCloseTo(p.legs[0]!.contracts - p.cost - p.fees, 6);
    expect(l.desks[0]).toMatchObject({ desk: "gap", calls: 1, scored: 1, positionsClosed: 1 });
  });
});

// These rebuild the schema, so they run last.
describe("migrations on a live database", () => {
  it("upgrades a database that already has the earlier migrations, keeping its data", async () => {
    const { migrations } = await import("@/db/migrations");
    await resetForTests();
    const p = getPool();
    // A database that stopped at migration 1 (as production once did), with data in it.
    await p.query(
      "CREATE TABLE schema_migrations (version int PRIMARY KEY, name text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())",
    );
    await p.query(migrations[0]!.sql);
    await p.query("INSERT INTO schema_migrations (version, name) VALUES (1, 'foundation')");
    await p.query(`INSERT INTO job_state (job, state) VALUES ('kalshi.catalogue', '{"cursor":"abc","done":false}')`);

    await ensureMigrated();

    const v = await p.query<{ version: number }>("SELECT version FROM schema_migrations ORDER BY version");
    expect(v.rows.map((r) => r.version)).toEqual(migrations.map((m) => m.version));
    const st = await p.query("SELECT state, lease_until FROM job_state WHERE job = 'kalshi.catalogue'");
    expect(st.rows[0].state).toEqual({ cursor: "abc", done: false });
    expect(st.rows[0].lease_until).toBeNull();
    // And the job can take its lease and resume from the saved place.
    let seen: unknown = null;
    await runJob("kalshi.catalogue", [], async (ctx) => {
      seen = ctx.state.cursor;
      return { outcome: "partial", processed: 0 };
    });
    expect(seen).toBe("abc");
  });

  it("upgrades the database production has today (migrations 1 and 2) without touching its records", async () => {
    const { migrations } = await import("@/db/migrations");
    await resetForTests();
    const p = getPool();
    await p.query(
      "CREATE TABLE schema_migrations (version int PRIMARY KEY, name text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())",
    );
    for (const m of migrations.slice(0, 2)) {
      await p.query(m.sql);
      await p.query("INSERT INTO schema_migrations (version, name) VALUES ($1, $2)", [m.version, m.name]);
    }
    // Records logged before the upgrade.
    await saveCatalogue([{ ...rec(), marketId: "before-upgrade" }], policy);
    await saveSnapshots([bookSnap("polyus", "before-upgrade", new Date("2026-12-01T04:00:00Z"))]);
    const before = await p.query("SELECT id, read_at, yes_bids FROM price_snapshots");

    await ensureMigrated();

    const v = await p.query<{ version: number }>("SELECT version FROM schema_migrations ORDER BY version");
    expect(v.rows.map((r) => r.version)).toEqual(migrations.map((m) => m.version));
    expect((await p.query("SELECT id, read_at, yes_bids FROM price_snapshots")).rows).toEqual(before.rows);
    // And a call can be made on a market and snapshot that predate the upgrade.
    const snapshotId = Number(before.rows[0].id);
    const fill = paperBuy("yes", { yesBids: [[0.38, 200]], yesAsks: [[0.4, 100], [0.46, 100]] }, P_TERMS, { maxContracts: 5 });
    const made = await recordIdea(
      [{ desk: "gap", venue: "polyus", marketId: "before-upgrade", side: "yes", ourProbYes: 0.5, snapshotId, feeTerms: P_TERMS, limitPrice: null, fill, edgeAfterFees: 0.05, reasons: "after upgrade", sources: [], aiModel: null, promptVersion: null }],
      { madeAt: new Date("2026-12-01T05:00:00Z") },
    );
    expect(made.ids).toHaveLength(1);
  });

  it("several instances starting at once apply each migration exactly once", async () => {
    const { migrations } = await import("@/db/migrations");
    const { runMigrations } = await import("@/lib/db");
    await resetForTests();
    await Promise.all([runMigrations(), runMigrations(), runMigrations()]);
    const v = await getPool().query<{ version: number }>("SELECT version FROM schema_migrations ORDER BY version");
    expect(v.rows.map((r) => r.version)).toEqual(migrations.map((m) => m.version));
    // No advisory lock is left behind on any connection.
    const locks = await getPool().query("SELECT 1 FROM pg_locks WHERE locktype = 'advisory'");
    expect(locks.rows).toHaveLength(0);
  });
});

describe("selling early, after the fact", () => {
  it("finds the best and worst logged moment to sell between the call and the close, and nothing outside it", async () => {
    const made = await makeCall({ marketId: "exit-mkt", desk: "news" }); // YES bought at 15:00 UTC Dec 1
    await getPool().query("UPDATE markets SET close_time = '2026-12-05T00:00:00Z' WHERE market_id = 'exit-mkt'");
    const book = (at: string, bid: number, qty = 500) => ({
      ...bookSnap("polyus", "exit-mkt", new Date(at)),
      yesBid: bid, yesAsk: bid + 0.02, yesBids: [[bid, qty]] as [number, number][], yesAsks: [[bid + 0.02, qty]] as [number, number][],
    });
    await saveSnapshots([
      book("2026-12-01T14:00:00Z", 0.97), // before the call: never counted
      book("2026-12-02T18:00:00Z", 0.9),
      book("2026-12-03T18:00:00Z", 0.2),
      book("2026-12-04T18:00:00Z", 0.55, 10), // thin: only 10 could be sold
      book("2026-12-06T18:00:00Z", 0.99), // after the close: never counted
    ]);
    const c = (await buildLedger({ exits: true })).calls.find((x) => x.id === made.ids[0])!;
    expect(c.bestExit).toMatchObject({ bid: 0.9, sold: made.fill.contracts, depthKnown: true });
    expect(c.bestExit!.at.toISOString()).toBe("2026-12-02T18:00:00.000Z");
    expect(c.bestExit!.pnl).toBeGreaterThan(0);
    expect(c.worstExit).toMatchObject({ bid: 0.2 });
    expect(c.worstExit!.pnl).toBeLessThan(0);
    // The market has closed, so its moments are kept and the next read gives the same answer from the cache.
    expect(await q("SELECT call_id FROM exit_cache")).toEqual([{ call_id: String(made.ids[0]) }]);
    const again = (await buildLedger({ exits: true })).calls.find((x) => x.id === made.ids[0])!;
    expect(again.bestExit).toEqual(c.bestExit);
    expect(again.worstExit).toEqual(c.worstExit);
    expect(again.takeProfit).toEqual(c.takeProfit);

    const { loadExitSnapshots } = await import("@/lib/ledger");
    const { exitDays } = await import("@/rules/measures");
    const days = exitDays(c, await loadExitSnapshots(c.id));
    expect(days.map((d) => d.day)).toEqual(["2026-12-02", "2026-12-03", "2026-12-04"]);
    expect(days[2]!.high).toMatchObject({ bid: 0.55, sold: 10 });

    // Taking profit at 89 cents: the first logged price at or above it (Dec 2, 90¢), compared with holding.
    expect(c.takeProfitApplies).toBe(true);
    expect(c.takeProfit!.exit.at.toISOString()).toBe("2026-12-02T18:00:00.000Z");
    expect(c.takeProfit!.pnl).toBe(c.bestExit!.pnl);
    await saveResolution({ venue: "polyus", marketId: "exit-mkt", outcome: "no", settlementValue: 0, resolvedAt: null, source: "test", venueStatus: null, raw: {} });
    const l2 = await buildLedger({ exits: true });
    const line = l2.desks.find((d) => d.desk === c.desk)!.takeProfit!;
    expect(line).toMatchObject({ calls: 1, triggered: 1, soldWaiting: 0 });
    expect(line.pnl).toBeCloseTo(c.takeProfit!.pnl!, 2);
    expect(line.holdPnl).toBeLessThan(0); // held to a NO result, the YES fill lost everything
    expect((await buildLedger()).desks[0]!.takeProfit).toBeNull(); // not loaded unless asked
  });
});

describe("selling early on a market still open", () => {
  it("keeps the moments so far and adds later snapshots, with the same answer as reading everything again", async () => {
    const made = await makeCall({ marketId: "exit-open", desk: "news" }); // YES bought at 15:00 UTC Dec 1
    await getPool().query("UPDATE markets SET close_time = now() + interval '30 days' WHERE market_id = 'exit-open'");
    const book = (at: Date, bid: number) => ({
      ...bookSnap("polyus", "exit-open", at),
      yesBid: bid, yesAsk: bid + 0.02, yesBids: [[bid, 500]] as [number, number][], yesAsks: [[bid + 0.02, 500]] as [number, number][],
    });
    await saveSnapshots([book(new Date("2026-12-02T18:00:00Z"), 0.9), book(new Date("2026-12-03T18:00:00Z"), 0.2)]);
    const first = (await buildLedger({ exits: true })).calls.find((x) => x.id === made.ids[0])!;
    expect(first.bestExit).toMatchObject({ bid: 0.9 });
    const [row] = await q<{ final: boolean; through: Date | null }>("SELECT final, through FROM exit_cache WHERE call_id = $1", [made.ids[0]]);
    expect(row).toMatchObject({ final: false });
    expect(row!.through).not.toBeNull();

    // Later prices: one better, one worse, one equal to the best so far (the earlier one stays).
    const soon = Date.now() - 60_000;
    await saveSnapshots([book(new Date(soon - 2000), 0.9), book(new Date(soon - 1000), 0.95), book(new Date(soon), 0.1)]);
    const second = (await buildLedger({ exits: true })).calls.find((x) => x.id === made.ids[0])!;
    expect(second.bestExit).toMatchObject({ bid: 0.95 });
    expect(second.worstExit).toMatchObject({ bid: 0.1 });
    expect(second.takeProfit!.exit.at.toISOString()).toBe("2026-12-02T18:00:00.000Z");

    await getPool().query("DELETE FROM exit_cache");
    const full = (await buildLedger({ exits: true })).calls.find((x) => x.id === made.ids[0])!;
    expect(second.bestExit).toEqual(full.bestExit);
    expect(second.worstExit).toEqual(full.worstExit);
    expect(second.takeProfit).toEqual(full.takeProfit);
  });
});

describe("RSS feed of the calls", () => {
  it("lists our own first calls and their results, newest first, with the baselines left out unless asked", async () => {
    const { FEED_DEFAULTS, feedItems, renderRss } = await import("@/lib/feed");
    const ours = await makeCall({ marketId: "feed-a", desk: "news", madeAt: new Date("2026-12-01T15:00:00Z") });
    await makeCall({ marketId: "feed-b", desk: "base.random", madeAt: new Date("2026-12-01T16:00:00Z") });
    await saveResolution({ venue: "polyus", marketId: "feed-a", outcome: "yes", settlementValue: 1, resolvedAt: null, source: "test", venueStatus: null, raw: {} });
    const l = await buildLedger();
    const items = feedItems(l.calls, FEED_DEFAULTS, "https://example.test");
    expect(items.map((i) => i.guid)).toEqual([`result-${ours.ids[0]}`, `call-${ours.ids[0]}`]);
    expect(items[0]!.title).toMatch(/won \+\$/);
    expect(items[1]!.link).toBe(`https://example.test/calls/${ours.ids[0]}`);
    expect(feedItems(l.calls, { ...FEED_DEFAULTS, baselines: true }, "o").map((i) => i.guid)).toHaveLength(3);
    expect(feedItems(l.calls, { ...FEED_DEFAULTS, results: false }, "o").map((i) => i.guid)).toEqual([`call-${ours.ids[0]}`]);

    const xml = renderRss([{ ...items[1]!, title: 'A & B <"x">' }], "https://example.test", "Predict calls", new Date("2026-12-06T12:00:00Z"));
    expect(xml).toContain("<title>A &amp; B &lt;&quot;x&quot;&gt;</title>");
    expect(xml).toContain(`<pubDate>Tue, 01 Dec 2026 15:00:00 GMT</pubDate>`);
    expect(xml).not.toMatch(/<p>/); // the description's HTML is escaped
  });
});

describe("paper book curve from logged prices", () => {
  it("marks an open position at the last two-sided price at or before each moment", async () => {
    const { loadBookCurve } = await import("@/lib/equity");
    await makeCall({ marketId: "curve-mkt", desk: "news" });
    const l = await buildLedger();
    const p = l.positions.find((x) => x.legs.some((g) => g.marketId === "curve-mkt"));
    expect(p).toBeDefined();
    const leg = p!.legs[0]!;
    await saveSnapshots([
      { ...bookSnap("polyus", "curve-mkt", new Date(p!.openedAt.getTime() + 3600_000)), yesBid: 0.7, yesAsk: 0.72 },
      { ...bookSnap("polyus", "curve-mkt", new Date(p!.openedAt.getTime() + 2 * 3600_000)), yesBid: 0, yesAsk: 0.72 }, // one-sided: skipped
    ]);
    const pts = await loadBookCurve(l, new Date(p!.openedAt.getTime() + 3 * 3600_000));
    const last = pts[pts.length - 1]!;
    const side = leg.side === "yes" ? 0.71 : 0.29;
    expect(last.open).toBeCloseTo(leg.contracts * side - leg.cost - leg.fee, 2);
    expect(last.openPositions).toBe(1);
  });
});

describe("closing prices are looked up once", () => {
  const snap = (id: string, at: string, yesBid: number, yesAsk: number) => ({ ...bookSnap("polyus", id, new Date(at)), yesBid, yesAsk });
  const setClose = (id: string, at: string) => getPool().query("UPDATE markets SET close_time = $2 WHERE market_id = $1", [id, at]);

  it("gives the same price from the cache as from the snapshots, and looks again when the close moves", async () => {
    const { loadMarks } = await import("@/lib/ledger");
    await makeCall({ marketId: "shut", madeAt: new Date("2026-12-01T15:00:00Z") });
    await makeCall({ marketId: "live", madeAt: new Date("2026-12-01T15:00:00Z") });
    await setClose("shut", "2026-12-02T12:00:00.123456Z");
    await setClose("live", "2099-01-01T00:00:00Z");
    await saveSnapshots([
      snap("shut", "2026-12-02T10:00:00Z", 0.7, 0.72),
      snap("shut", "2026-12-02T11:00:00Z", 0, 0.72), // one-sided: not a price
      snap("shut", "2026-12-02T13:00:00Z", 0.9, 0.92), // after the close
      snap("live", "2026-12-02T10:00:00Z", 0.3, 0.32),
    ]);
    const first = await loadMarks();
    expect(first.get("polyus|shut")).toMatchObject({ closedAt: new Date("2026-12-02T12:00:00.123Z"), close: { yesMid: 0.71, readAt: new Date("2026-12-02T10:00:00Z") } });
    // Only the finished market is kept.
    expect(await q("SELECT market_id, yes_bid::float8 AS bid FROM close_marks")).toEqual([{ market_id: "shut", bid: 0.7 }]);
    expect(await loadMarks()).toEqual(first);
    // It really is read from the cache...
    await getPool().query("UPDATE close_marks SET yes_bid = 0.5, yes_ask = 0.52");
    expect((await loadMarks()).get("polyus|shut")!.close!.yesMid).toBe(0.51);
    // ...but never for a moment before the close, nor once the close has moved.
    expect((await loadMarks(new Date("2026-12-02T10:30:00Z"))).get("polyus|shut")).toMatchObject({ closedAt: null, close: null, latest: { yesMid: 0.71 } });
    await setClose("shut", "2026-12-02T14:00:00Z");
    expect((await loadMarks()).get("polyus|shut")!.close!.yesMid).toBe(0.91);
    expect((await loadMarks()).get("polyus|shut")!.close!.yesMid).toBe(0.91);
  });

  it("remembers that a market never had a two-sided price, and waits an hour after the close before keeping anything", async () => {
    const { loadMarks } = await import("@/lib/ledger");
    await makeCall({ marketId: "none", madeAt: new Date("2026-12-01T15:00:00Z") });
    await makeCall({ marketId: "just", madeAt: new Date("2026-12-01T15:00:00Z") });
    await setClose("none", "2026-12-01T14:00:00Z"); // before its first logged price
    await getPool().query("UPDATE markets SET close_time = now() - interval '10 minutes' WHERE market_id = 'just'");
    const first = await loadMarks();
    expect(first.get("polyus|none")).toMatchObject({ close: null, latest: null });
    expect(first.get("polyus|just")!.close).not.toBeNull();
    expect(await q("SELECT market_id, yes_bid FROM close_marks")).toEqual([{ market_id: "none", yes_bid: null }]);
    expect(await loadMarks()).toEqual(first);
  });
});

describe("markets whose rules mention YouTube", () => {
  it("searches each text once, picks up where it was cut off, and follows changed texts", async () => {
    const { youTubeMarkets } = await import("@/jobs/keyed");
    const yt = "Views of https://youtu.be/abcdefghijk";
    for (const [id, rules] of [["a", "plain"], ["b", yt], ["c", "plain"], ["d", yt]] as const) await saveCatalogue([{ ...rec(), marketId: id, rulesPrimary: rules }], policy);
    const old = () => getPool().query("ALTER TABLE market_versions DISABLE TRIGGER ALL; UPDATE market_versions SET first_seen_at = now() - interval '1 day'; ALTER TABLE market_versions ENABLE TRIGGER ALL");
    const state: Parameters<typeof youTubeMarkets>[1] = {};
    const ctx = { hasTime: () => true, saveState: async () => {} };
    expect(await youTubeMarkets(ctx, state)).toEqual([]); // all too new to be sure none is still being written
    await old();
    let turns = 1;
    await expect(youTubeMarkets({ ...ctx, hasTime: () => turns-- > 0 }, state, 2)).rejects.toThrow(/time budget/);
    expect(state.youtubeTexts).toEqual({ through: 2, versions: [2], last: 4 });
    expect((await youTubeMarkets(ctx, state, 2)).map((r) => r.market_id)).toEqual(["b", "d"]);
    // Nothing new: no text is searched again.
    expect((await youTubeMarkets({ ...ctx, hasTime: () => false }, state)).map((r) => r.market_id)).toEqual(["b", "d"]);
    await saveCatalogue([{ ...rec(), marketId: "b", rulesPrimary: "plain now" }, { ...rec(), marketId: "c", rulesPrimary: yt }], policy);
    await getPool().query("UPDATE markets SET resolved = true WHERE market_id = 'd'");
    await old();
    expect((await youTubeMarkets(ctx, state)).map((r) => r.market_id)).toEqual(["c"]);
  });
});

describe("EIA's gasoline and oil prices through FRED", () => {
  it("saves each price once, skips holidays, never shows the key, and leaves the other keyed sources alone", async () => {
    const { keyedJob, KEYED_ORDER } = await import("@/jobs/keyed");
    const obs: Record<string, [string, string][]> = {
      GASREGW: [["2026-12-28", "3.318"], ["2026-12-21", "3.324"]],
      DCOILWTICO: [["2026-12-28", "82.42"], ["2026-12-25", "."], ["2026-12-24", "83.18"]],
    };
    const asked: string[] = [];
    const realFetch = globalThis.fetch;
    const realKey = process.env.FRED_API_KEY;
    process.env.FRED_API_KEY = "test-key-123456";
    globalThis.fetch = (async (u: string | URL | Request) => {
      const url = new URL(String(u instanceof Request ? u.url : u));
      asked.push(url.hostname);
      const id = url.searchParams.get("series_id")!;
      return Response.json({ observations: obs[id]!.map(([date, value]) => ({ date, value, realtime_start: "2026-12-31" })) });
    }) as typeof fetch;
    try {
      // Every other service was read a moment ago, so only this one is due.
      const services = Object.fromEntries(KEYED_ORDER.filter((s) => s !== "eia").map((s) => [s, { lastTriedAt: Date.now() }]));
      const run = () =>
        keyedJob({ job: "t", deadline: Date.now() + 60_000, timeLeft: () => 60_000, hasTime: () => true, state: { services: { ...services } }, saveState: async () => {}, retries: 0, onRetry: () => {} });
      const first = await run();
      expect(first.health).toEqual([{ source: "keyed.eia", ok: true, detail: { read: 4, newOrChanged: 4, from: "FRED", latest: { gasoline: "2026-12-28: 3.318 $/GAL", wti: "2026-12-28: 82.42 $/BBL" } } }]);
      expect((await run()).health![0]!.detail).toMatchObject({ read: 4, newOrChanged: 0 });
      expect(new Set(asked)).toEqual(new Set(["api.stlouisfed.org"]));
      const rows = await q("SELECT source, subject, value::float8 AS value, unit, url FROM actuals WHERE source LIKE 'fred.%' ORDER BY id");
      expect(rows).toHaveLength(4);
      expect(rows[0]).toEqual({ source: "fred.gasoline", subject: "us.gasoline.regular:2026-12-28", value: 3.318, unit: "$/GAL", url: "https://fred.stlouisfed.org/series/GASREGW" });
      expect(JSON.stringify([first, rows])).not.toContain("test-key");
    } finally {
      globalThis.fetch = realFetch;
      if (realKey === undefined) delete process.env.FRED_API_KEY;
      else process.env.FRED_API_KEY = realKey;
    }
  });
});
