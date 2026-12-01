import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

// AI spend by category on the Settings page, against a real Postgres.
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL ?? "postgres://predict:predict@localhost:5432/predict_test";

const { closePool, ensureMigrated, getPool, q, resetForTests } = await import("@/lib/db");
const { spendByPurpose } = await import("@/lib/ai");

beforeAll(async () => {
  await resetForTests();
  await ensureMigrated();
});
beforeEach(async () => {
  await getPool().query("TRUNCATE ai_usage RESTART IDENTITY CASCADE");
});
afterAll(async () => {
  await closePool();
});

const ins = (day: string, purpose: string, cost: number, outcome = "ok") =>
  q("INSERT INTO ai_usage (et_day, purpose, model_requested, cost_usd, outcome) VALUES ($1, $2, 'm', $3, $4)", [day, purpose, cost, outcome]);

describe("AI spend by category", () => {
  it("adds up spend and requests by purpose, today, the last 7 days and all time", async () => {
    await ins("2026-12-01", "gap.final", 0.03);
    await ins("2026-12-01", "gap.final", 0.03, "refused");
    await ins("2026-11-28", "gap.final", 0.05);
    await ins("2026-11-01", "news.triage", 0.01);
    const rows = await spendByPurpose("2026-12-01");
    const gap = rows.find((r) => r.purpose === "gap.final")!;
    expect(gap.label).toBe("Cross-venue matching: careful check");
    expect(gap.today).toBeCloseTo(0.06, 6);
    expect(gap.todayRequests).toBe(2);
    expect(gap.week).toBeCloseTo(0.11, 6);
    expect(gap.weekRequests).toBe(3);
    expect(gap.all).toBeCloseTo(0.11, 6);
    expect(gap.failed).toBe(1);
    const news = rows.find((r) => r.purpose === "news.triage")!;
    expect([news.today, news.week, news.all]).toEqual([0, 0, 0.01]);
    expect(rows[0]!.purpose).toBe("gap.final"); // largest spend first
  });
});
