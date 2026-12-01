import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// The results job against a real Postgres, with the two venues' network reads
// replaced (no network). Found in production on 2026-12-01: one Polymarket US
// market marked resolved with no settlement published stopped every later
// result from being read.
process.env.DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? "postgres://predict:predict@localhost:5432/predict_test";

vi.mock("@/venues/polyus", async (original) => {
  const real = await original<typeof import("@/venues/polyus")>();
  return { ...real, fetchPolyMarketBySlugs: vi.fn(), fetchPolySettlement: vi.fn() };
});
vi.mock("@/venues/kalshi", async (original) => {
  const real = await original<typeof import("@/venues/kalshi")>();
  return { ...real, fetchKalshiMarkets: vi.fn(async () => ({ markets: [] })) };
});

const { closePool, ensureMigrated, getPool, q, resetForTests } = await import("@/lib/db");
const { saveCatalogue } = await import("@/lib/store");
const { DEFAULT_SETTINGS } = await import("@/lib/settings");
const { healthView, recentEvents } = await import("@/lib/health");
const { HttpError } = await import("@/lib/http");
const { runJob } = await import("@/jobs/runner");
const { resolutions } = await import("@/jobs/resolutions");
const polyus = await import("@/venues/polyus");
import type { CatalogueRecord } from "@/venues/types";

beforeAll(async () => {
  await resetForTests();
  await ensureMigrated();
});
beforeEach(async () => {
  await getPool().query(
    `TRUNCATE call_notes, calls, rule_versions, snapshot_passes, settings, settings_log, source_health, source_events,
       job_state, job_runs, markets, market_versions, price_snapshots, resolutions, series_versions RESTART IDENTITY CASCADE`,
  );
  vi.mocked(polyus.fetchPolyMarketBySlugs).mockReset();
  vi.mocked(polyus.fetchPolySettlement).mockReset();
});
afterAll(async () => {
  await closePool();
});

const closed = (marketId: string): CatalogueRecord => ({
  venue: "polyus", marketId, eventId: null, seriesId: null, title: marketId, subtitle: null, rulesPrimary: "Rules.", rulesSecondary: null,
  settlementSources: null, contractTermsUrl: null, venueCategory: "crypto", openTime: null, closeTime: new Date(Date.now() - 3600_000).toISOString(),
  expectedResolveTime: null, latestResolveTime: null, status: "MARKET_STATUS_OPEN",
  feeSchedule: { model: "quadratic", venueFeeType: "theta", coefficient: 0.11, multiplier: null, source: "test" }, url: null, raw: {},
});

describe("Polymarket US results", () => {
  it("a market marked resolved with no settlement published does not hold up the others", async () => {
    await saveCatalogue([closed("m-a"), closed("m-b"), closed("m-c")], DEFAULT_SETTINGS.mi_policy);
    vi.mocked(polyus.fetchPolyMarketBySlugs).mockImplementation(async (slugs: string[]) => ({
      markets: slugs.map((slug) => ({ id: slug, slug, status: "MARKET_STATUS_RESOLVED" })),
    }));
    vi.mocked(polyus.fetchPolySettlement).mockImplementation(async (slug: string) => {
      if (slug === "m-b") throw new HttpError(404, `https://gateway.polymarket.us/v1/markets/${slug}/settlement`, '{"code":5,"message":"Settlement not found"}');
      return { slug, settlement: slug === "m-a" ? 1 : 0 };
    });

    const r = await runJob("resolutions", ["kalshi.resolutions", "polyus.resolutions"], resolutions);
    expect(r.outcome).toBe("done");
    expect(r.processed).toBe(2);
    const rows = await q<{ market_id: string; outcome: string }>("SELECT market_id, outcome FROM resolutions ORDER BY market_id");
    expect(rows).toEqual([{ market_id: "m-a", outcome: "yes" }, { market_id: "m-c", outcome: "no" }]);
    // The one without a settlement stays unresolved, is not invented, and goes back in the line to be checked again.
    const [b] = await q<{ resolved: boolean; result_checked_at: Date | null }>("SELECT resolved, result_checked_at FROM markets WHERE market_id = 'm-b'");
    expect(b).toMatchObject({ resolved: false });
    expect(b!.result_checked_at).not.toBeNull();
    // The source stays healthy, and the fallback is logged with its reason.
    const h = (await healthView()).find((x) => x.source === "polyus.resolutions")!;
    expect(h.status).toBe("ok");
    expect(h.detail).toMatchObject({ checked: 3, due: 3, resolvedWithoutSettlement: 1, errors: 0 });
    const events = await recentEvents(10);
    expect(events.find((e) => e.kind === "fallback")!.message).toMatch(/1 market\(s\) are marked resolved by Polymarket US but it has published no settlement/);

    // Next run: only the one still unresolved is asked about again.
    await runJob("resolutions", ["kalshi.resolutions", "polyus.resolutions"], resolutions);
    expect(vi.mocked(polyus.fetchPolyMarketBySlugs).mock.calls.at(-1)![0]).toEqual(["m-b"]);
  });

  it("is marked failing when every settlement read fails, or the list cannot be read", async () => {
    await saveCatalogue([closed("m-a"), closed("m-b")], DEFAULT_SETTINGS.mi_policy);
    vi.mocked(polyus.fetchPolyMarketBySlugs).mockImplementation(async (slugs: string[]) => ({
      markets: slugs.map((slug) => ({ id: slug, slug, status: "MARKET_STATUS_RESOLVED" })),
    }));
    vi.mocked(polyus.fetchPolySettlement).mockRejectedValue(new Error("connection reset"));
    await runJob("resolutions", ["kalshi.resolutions", "polyus.resolutions"], resolutions);
    let h = (await healthView()).find((x) => x.source === "polyus.resolutions")!;
    expect(h.status).toBe("failing");
    expect(h.last_error).toMatch(/connection reset/);

    vi.mocked(polyus.fetchPolyMarketBySlugs).mockRejectedValue(new Error("gateway down"));
    await runJob("resolutions", ["kalshi.resolutions", "polyus.resolutions"], resolutions);
    h = (await healthView()).find((x) => x.source === "polyus.resolutions")!;
    expect(h.status).toBe("failing");
    expect(h.last_error).toMatch(/gateway down/);
    expect(await q("SELECT 1 FROM resolutions")).toHaveLength(0);
  });
});
