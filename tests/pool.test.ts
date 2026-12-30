import { afterAll, beforeAll, describe, expect, it } from "vitest";

process.env.DATABASE_URL = process.env.TEST_DATABASE_URL ?? "postgres://predict:predict@localhost:5432/predict_test";
const { closePool, ensureMigrated, getPool, q, resetForTests, setQueryListener, tx } = await import("@/lib/db");
const { watched } = await import("@/lib/strain");

beforeAll(async () => {
  await resetForTests();
  await ensureMigrated();
  await getPool().query("CREATE TABLE pair_rows (id int PRIMARY KEY, n int NOT NULL)");
  await getPool().query("INSERT INTO pair_rows VALUES (1, 0), (2, 0)");
});
afterAll(async () => {
  await closePool();
});

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("the shared database connections", () => {
  it("lets a quick read through while several slow ones run", async () => {
    // The hourly stall: four slow reads held every connection, and all other jobs waited behind them.
    const slow = Array.from({ length: 4 }, () => q("SELECT pg_sleep(1.5)"));
    await pause(50);
    const t = performance.now();
    await q("SELECT 1");
    expect(performance.now() - t).toBeLessThan(700);
    await Promise.all(slow);
  });

  it("says how long each statement held a connection", async () => {
    const seen: { label: string; held: number }[] = [];
    setQueryListener((label, _wait, held) => seen.push({ label, held }));
    await q("SELECT\n   pg_sleep($1::float8)", [0.2]);
    await tx(async (c) => c.query("SELECT 1"), { label: "a named one" });
    setQueryListener(null);
    expect(seen.map((s) => s.label)).toEqual(["SELECT pg_sleep($1::float8)", "a named one"]);
    expect(seen[0]!.held).toBeGreaterThan(180);
  });

  it("runs a transaction again when the database cancels it for a lock standoff, and loses no write", async () => {
    let runs = 0;
    const add = (first: number, second: number) =>
      tx(async (c) => {
        runs += 1;
        await c.query("UPDATE pair_rows SET n = n + 1 WHERE id = $1", [first]);
        await pause(200);
        await c.query("UPDATE pair_rows SET n = n + 1 WHERE id = $1", [second]);
      }, { retry: true });
    await Promise.all([add(1, 2), add(2, 1)]);
    expect(runs).toBe(3);
    expect((await q<{ n: number }>("SELECT n FROM pair_rows ORDER BY id")).map((r) => r.n)).toEqual([2, 2]);
  });

  it("does not run a transaction again after any other error", async () => {
    let runs = 0;
    await expect(tx(async (c) => { runs += 1; await c.query("SELECT 1/0"); }, { retry: true })).rejects.toThrow(/division by zero/);
    expect(runs).toBe(1);
  });

  it("carries on after a connection is cut in the middle of a read", async () => {
    const cut = q("SELECT pg_sleep(5) AS cut_me").then(() => "finished", () => "failed");
    await pause(100);
    await q("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE query LIKE '%cut_me%' AND pid <> pg_backend_pid()");
    expect(await cut).toBe("failed");
    expect(await q<{ one: number }>("SELECT 1 AS one")).toEqual([{ one: 1 }]);
  });

  it("watching a job passes its answer and its error through", async () => {
    expect(await watched("a", async () => 5)).toBe(5);
    await expect(watched("b", async () => { throw new Error("no"); })).rejects.toThrow("no");
  });
});
