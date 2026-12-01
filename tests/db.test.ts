import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

// Integration tests against a real Postgres (local by default).
process.env.DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? "postgres://predict:predict@localhost:5432/predict_test";

const { closePool, ensureMigrated, getPool, q, resetForTests } = await import("@/lib/db");
const { saveCatalogue, saveResolution, saveSnapshots } = await import("@/lib/store");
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
    "TRUNCATE snapshot_passes, settings, settings_log, source_health, source_events, job_state, job_runs, markets, market_versions, price_snapshots, resolutions, series_versions RESTART IDENTITY CASCADE",
  ); // TRUNCATE is not a row operation, so the append-only triggers allow it (test cleanup only).
});
afterAll(async () => {
  await closePool();
});

const policy = DEFAULT_SETTINGS.mi_policy;
const rec = () => parsePolyCatalogue(pMarkets.markets[0]!);

describe("append-only record", () => {
  for (const table of ["market_versions", "price_snapshots", "resolutions", "source_events", "job_runs", "settings_log", "series_versions", "snapshot_passes"]) {
    it(`${table} rejects UPDATE and DELETE`, async () => {
      await expect(getPool().query(`UPDATE ${table} SET id = id`)).resolves.toBeDefined(); // no rows yet: no trigger fires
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
      await expect(getPool().query(`UPDATE ${table} SET id = id`)).rejects.toThrow(/append-only/);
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

    // A market pinned for a reason (later: a call or a gap pair) survives a re-pick
    // even when it no longer qualifies; an automatic one does not.
    await getPool().query("UPDATE markets SET watch_reason = 'call' WHERE market_id = 'p-1'");
    await setSetting("watch", { ...DEFAULT_SETTINGS.watch, maxDaysToClose: 1 });
    await pickWatchlist();
    expect(await watched()).toEqual(["polyus|p-1"]);
  });
});

// These rebuild the schema, so they run last.
describe("migrations on a live database", () => {
  it("upgrades a database that already has the earlier migrations, keeping its data", async () => {
    const { migrations } = await import("@/db/migrations");
    await resetForTests();
    const p = getPool();
    // The state production is in today: only migration 1 applied, with data.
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
