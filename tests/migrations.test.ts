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
  3: "a00aacbe9c04dd61d8ff0d53a288fb1574caea6587ec5658964a1fd39a92cbf6",
  4: "9322af0b8275cbc5daa2ee9dc5ac2237eb04bcac74ee6faa5dd7ad349a076060",
  5: "95e55d743b886d9ee532e65a0e54d5462ed4a525e9a8942fa546fde383d53c58",
  6: "4f31a7ab26534999d6693a2d2af98ad6a2ab2770e9aa77ffb20cecf6472680c3",
  7: "73ace3ddca219227f0219d1de00d0b6bf3f193444ffa6f433a40a1e398a4f2b4",
  8: "e9b7765f0c9cd5b086ac3595174039b103de449a54d3ff74e67d1197d94463f6",
  9: "d433b8f19505c44afc5108035d4e21cacffad143257e0993a4783af8bc0011dc",
  10: "68b23cc6805d2b5817ce07e8465e3d85b819994f17dd3f19a55ae302bc537265",
  11: "d01a5d30d3208fb24f6544b85569e3bc278037ebcfa1c074b75f2018db79d712",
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
