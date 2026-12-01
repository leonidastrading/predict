import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// HARD RULE: paper only. No order code anywhere, not even disabled.
// This test scans every source file for anything that could place, change or
// cancel an order, and for secrets written into the code.

const ROOT = path.resolve(__dirname, "..");
const SCAN_DIRS = ["src", "app", "scripts"];
const SCAN_FILES = ["proxy.ts", "next.config.ts", "vercel.json"];

function files(dir: string): string[] {
  const abs = path.join(ROOT, dir);
  let out: string[] = [];
  let entries: string[] = [];
  try {
    entries = readdirSync(abs);
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = path.join(abs, e);
    if (statSync(p).isDirectory()) out = out.concat(files(path.join(dir, e)));
    else if (/\.(ts|tsx|js|mjs|json)$/.test(e)) out.push(p);
  }
  return out;
}

const all = [...SCAN_DIRS.flatMap(files), ...SCAN_FILES.map((f) => path.join(ROOT, f))];

const FORBIDDEN: [RegExp, string][] = [
  [/portfolio\/orders/i, "Kalshi order endpoint"],
  [/\/v1\/orders/i, "Polymarket US order endpoint"],
  [/\/orders?\b["'`/]/i, "an orders path"],
  [/order_groups|orderGroups/i, "order groups"],
  [/batched?_?orders/i, "batch orders"],
  [/create_?order|place_?order|cancel_?order|amend_?order|modify_?order|insert_?order/i, "order function"],
  [/\bmethod\s*:\s*["'`](POST|PUT|PATCH|DELETE)["'`]/i, "a write HTTP method in a request"],
  [/close-position/i, "close position endpoint"],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, "a private key"],
  [/sk-ant-[A-Za-z0-9]/, "an Anthropic key"],
];

describe("hard rules in code", () => {
  it("scans a real set of files", () => {
    expect(all.length).toBeGreaterThan(10);
  });
  for (const [re, what] of FORBIDDEN) {
    it(`contains no ${what}`, () => {
      const hits = all.filter((f) => !f.endsWith("rules.test.ts") && re.test(readFileSync(f, "utf8")));
      expect(hits.map((h) => path.relative(ROOT, h))).toEqual([]);
    });
  }
  it("venue HTTP helper only sends GET", () => {
    const src = readFileSync(path.join(ROOT, "src/lib/http.ts"), "utf8");
    expect(src).toMatch(/method:\s*"GET"/);
    expect(src).not.toMatch(/method:\s*opts/);
  });
  it(".env.example lists names only", () => {
    const env = readFileSync(path.join(ROOT, ".env.example"), "utf8");
    for (const line of env.split("\n")) {
      if (!line.trim() || line.startsWith("#")) continue;
      expect(line).toMatch(/^[A-Z0-9_]+=$/);
    }
  });
});
