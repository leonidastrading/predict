import type { LedgerCall } from "@/lib/ledger";

/** One plain line for where a call stands. */
export function statusOf(c: LedgerCall): { text: string; tone: "" | "ok" | "bad" | "warn" } {
  if (c.score.scored) {
    return c.score.beatMarket ? { text: "beat the market", tone: "ok" } : { text: "did not beat the market", tone: "bad" };
  }
  if (c.score.reason === "not resolved yet") return { text: "waiting for the result", tone: "" };
  return { text: `not scored: ${c.score.reason}`, tone: "warn" };
}

/**
 * Has the call's market closed? True once it has a result, once its last price
 * before the close is logged, or once its close time (as the venue lists it
 * now) has passed. For the Calls page filter only.
 */
export function marketClosed(c: Pick<LedgerCall, "resolution" | "nowBasis" | "currentCloseTime">, now: Date): boolean {
  if (c.resolution || c.nowBasis === "settled" || c.nowBasis === "at close") return true;
  return c.currentCloseTime !== null && c.currentCloseTime.getTime() <= now.getTime();
}
