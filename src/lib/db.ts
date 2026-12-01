import { Pool, type PoolClient, type QueryResultRow } from "pg";
import { migrations } from "@/db/migrations";

// One small pool per function instance. Neon's pooled connection string works
// with the standard pg driver over TCP.
let pool: Pool | null = null;

/**
 * Ask for full certificate verification by name. The provider's URL says
 * "sslmode=require", which the driver treats as full verification today but
 * will weaken in its next major version. Being explicit keeps it strict.
 */
export function strictSslUrl(url: string): string {
  try {
    const u = new URL(url);
    u.searchParams.set("sslmode", "verify-full");
    return u.toString();
  } catch {
    return url;
  }
}

export function getPool(): Pool {
  if (!pool) {
    const raw = process.env.DATABASE_URL;
    if (!raw) throw new Error("DATABASE_URL is not set");
    const local = /@(localhost|127\.0\.0\.1)[:/]/.test(raw);
    const url = local ? raw : strictSslUrl(raw);
    pool = new Pool({
      connectionString: url,
      max: 3,
      idleTimeoutMillis: 10_000,
      ssl: local ? undefined : { rejectUnauthorized: true },
    });
  }
  return pool;
}

export async function q<T extends QueryResultRow = QueryResultRow>(
  text: string,
  params: unknown[] = [],
): Promise<T[]> {
  await ensureMigrated();
  const res = await getPool().query<T>(text, params as never[]);
  return res.rows;
}

export async function tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
  await ensureMigrated();
  const c = await getPool().connect();
  try {
    await c.query("BEGIN");
    const out = await fn(c);
    await c.query("COMMIT");
    return out;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

let migrated: Promise<void> | null = null;

export function ensureMigrated(): Promise<void> {
  if (!migrated) {
    migrated = runMigrations().catch((e) => {
      migrated = null;
      throw e;
    });
  }
  return migrated;
}

const MIGRATION_LOCK = 741852963;

/** Exported for tests; the app calls ensureMigrated(). */
export async function runMigrations(): Promise<void> {
  const p = getPool();
  // Fast path: everything is already applied, so no lock is needed.
  try {
    const have = new Set(
      (await p.query<{ version: number }>("SELECT version FROM schema_migrations")).rows.map((r) => r.version),
    );
    if (migrations.every((m) => have.has(m.version))) return;
  } catch (e) {
    // 42P01 = the table does not exist yet (a brand-new database).
    if ((e as { code?: string }).code !== "42P01") throw e;
  }
  // Apply what is missing inside ONE transaction, serialised by a
  // transaction-level advisory lock. A session-level lock is not safe here:
  // the database is reached through a transaction-mode pooler, where a lock
  // taken by one statement can be left behind on a different connection and
  // block every later start-up. This lock is released at COMMIT or ROLLBACK.
  const c = await p.connect();
  try {
    await c.query("BEGIN");
    await c.query("SELECT pg_advisory_xact_lock($1::bigint)", [MIGRATION_LOCK]);
    await c.query(
      "CREATE TABLE IF NOT EXISTS schema_migrations (version int PRIMARY KEY, name text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())",
    );
    const done = new Set(
      (await c.query<{ version: number }>("SELECT version FROM schema_migrations")).rows.map((r) => r.version),
    );
    for (const m of migrations) {
      if (done.has(m.version)) continue;
      await c.query(m.sql);
      await c.query("INSERT INTO schema_migrations (version, name) VALUES ($1, $2)", [m.version, m.name]);
    }
    await c.query("COMMIT");
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

/** Test helper: drop everything and close the pool. */
export async function resetForTests(): Promise<void> {
  const p = getPool();
  await p.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  migrated = null;
}

export async function closePool(): Promise<void> {
  if (pool) await pool.end();
  pool = null;
  migrated = null;
}
