import { describe, expect, it } from "vitest";
import { migrations } from "@/db/migrations";
import { sha256 } from "@/lib/hash";

// A migration that has run against the live database must never be edited:
// the live schema would silently differ from the code. Each shipped migration
// is pinned here by the hash of its SQL. To change the schema, add a new
// migration with the next number and pin it here in the same commit.
const SHIPPED: Record<number, string> = {
  1: "b79a981d0affa9a5e82406fd739cc7d4b256f314ff0c156b73e39c8acea8d00f",
  2: "59ab285ff28cbae755cf4669ea04b7fc7fbf61c2e17941ec3048644b6b8349be",
};

describe("migrations", () => {
  it("are numbered 1, 2, 3, ... with no gaps", () => {
    expect(migrations.map((m) => m.version)).toEqual(migrations.map((_, i) => i + 1));
  });

  it("every migration is pinned, and no shipped migration has been edited", () => {
    for (const m of migrations) {
      expect(SHIPPED[m.version], `migration ${m.version} (${m.name}) is not pinned in SHIPPED`).toBeDefined();
      expect(sha256(m.sql), `migration ${m.version} (${m.name}) was edited after shipping`).toBe(SHIPPED[m.version]);
    }
    expect(Object.keys(SHIPPED)).toHaveLength(migrations.length);
  });

  it("never drop or rewrite the record", () => {
    for (const m of migrations) {
      expect(m.sql).not.toMatch(/\bDROP\s+(TABLE|TRIGGER|COLUMN)\b/i);
      expect(m.sql).not.toMatch(/\bTRUNCATE\b/i);
      expect(m.sql).not.toMatch(/\bDELETE\s+FROM\b/i);
    }
  });
});
