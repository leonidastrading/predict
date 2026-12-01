import type { LedgerCall } from "@/lib/ledger";

/** One plain line for where a call stands. */
export function statusOf(c: LedgerCall): { text: string; tone: "" | "ok" | "bad" | "warn" } {
  if (c.score.scored) {
    return c.score.beatMarket ? { text: "beat the market", tone: "ok" } : { text: "did not beat the market", tone: "bad" };
  }
  if (c.score.reason === "not resolved yet") return { text: "waiting for the result", tone: "" };
  return { text: `not scored: ${c.score.reason}`, tone: "warn" };
}
