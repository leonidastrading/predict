// RULES: how a call is scored. The main measure is whether our probability
// beat the market's own price at the moment of the call. Only two things are
// used: numbers recorded on the call at that moment, and the venue's published
// result. Nothing read after the call can change how it is judged.

export const SCORING_RULES = {
  /** Probabilities are clipped to [clip, 1 - clip] for log loss, so one miss cannot be infinite. */
  logLossClip: 0.001,
  /** The market's probability at the call: the midpoint of the best YES bid and ask. */
  marketPrice: "midpoint of the best YES bid and best YES ask in the call's snapshot",
  /** The same desk calling the same market the same way within this window is a repeat. */
  repeatWindowHours: 24,
} as const;

export type Outcome01 = 0 | 1;

export function brier(pYes: number, y: Outcome01): number {
  return (pYes - y) ** 2;
}

export function logLoss(pYes: number, y: Outcome01): number {
  const c = SCORING_RULES.logLossClip;
  const p = Math.min(1 - c, Math.max(c, pYes));
  return -Math.log(y === 1 ? p : 1 - p);
}

/** The market's YES probability from a two-sided quote, else null. */
export function marketProbYes(yesBid: number | null, yesAsk: number | null): number | null {
  if (yesBid === null || yesAsk === null) return null;
  if (!(yesBid > 0) || !(yesAsk < 1) || yesAsk < yesBid) return null;
  return (yesBid + yesAsk) / 2;
}

/** Why a call carries no score. Empty string means it is (or will be) scored. */
export type UnscoredReason =
  | ""
  | "repeat"
  | "no fill possible"
  | "no two-sided market price at the call"
  | "resolution disputed"
  | "market did not resolve to yes or no"
  | "not resolved yet";

export interface ScoreInputs {
  isRepeat: boolean;
  fillPossible: boolean;
  ourProbYes: number;
  marketProbYes: number | null;
  /** The venue's published result, if any. */
  outcome: "yes" | "no" | "scalar" | "disputed" | "void" | null;
}

export interface CallScore {
  scored: boolean;
  reason: UnscoredReason;
  y: Outcome01 | null;
  brierOurs: number | null;
  brierMarket: number | null;
  logLossOurs: number | null;
  logLossMarket: number | null;
  /** True when our Brier score is lower than the market's. */
  beatMarket: boolean | null;
}

export function scoreCall(i: ScoreInputs): CallScore {
  const none = (reason: UnscoredReason): CallScore => ({
    scored: false,
    reason,
    y: null,
    brierOurs: null,
    brierMarket: null,
    logLossOurs: null,
    logLossMarket: null,
    beatMarket: null,
  });
  if (i.isRepeat) return none("repeat");
  if (!i.fillPossible) return none("no fill possible");
  if (i.marketProbYes === null) return none("no two-sided market price at the call");
  if (i.outcome === null) return none("not resolved yet");
  if (i.outcome === "disputed") return none("resolution disputed");
  if (i.outcome !== "yes" && i.outcome !== "no") return none("market did not resolve to yes or no");
  const y: Outcome01 = i.outcome === "yes" ? 1 : 0;
  const bo = brier(i.ourProbYes, y);
  const bm = brier(i.marketProbYes, y);
  return {
    scored: true,
    reason: "",
    y,
    brierOurs: bo,
    brierMarket: bm,
    logLossOurs: logLoss(i.ourProbYes, y),
    logLossMarket: logLoss(i.marketProbYes, y),
    beatMarket: bo < bm,
  };
}

/** Dollars a held position pays at resolution, per contract, for the side held. */
export function payoutPerContract(
  side: "yes" | "no",
  outcome: "yes" | "no" | "scalar" | "void" | "disputed" | null,
  settlementValueYes: number | null,
): number | null {
  if (outcome === "yes") return side === "yes" ? 1 : 0;
  if (outcome === "no") return side === "no" ? 1 : 0;
  // A scalar or void settlement pays the published value to YES and the rest to NO.
  if ((outcome === "scalar" || outcome === "void") && settlementValueYes !== null) {
    return side === "yes" ? settlementValueYes : 1 - settlementValueYes;
  }
  return null;
}
