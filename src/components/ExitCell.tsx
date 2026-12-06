import { usd } from "@/lib/num";
import { fmtET, timeLeft } from "@/lib/time";
import { MEASURE_RULES, type ExitValue, type TakeProfit } from "@/rules/measures";

// Selling early, after the fact: what selling the whole paper fill would have
// made at the best (or worst) moment logged. Never an input to a call.

export const signedUsd = (n: number) => `${n > 0 ? "+" : n < 0 ? "−" : ""}${usd(Math.abs(n))}`;
const cents = (p: number) => `${(p * 100).toFixed(1)}¢`;
const tone = (n: number) => (n > 0 ? "up" : n < 0 ? "down" : "");

export function partialNote(v: ExitValue): string | null {
  if (!v.depthKnown) return "no depth shown: all counted at the best bid";
  if (v.sold < v.wanted) return `only ${v.sold.toLocaleString()} of ${v.wanted.toLocaleString()} could be sold at the bids shown`;
  return null;
}

export function TakeProfitNote({ tp, applies }: { tp: TakeProfit | null; applies: boolean }) {
  const at = `${(MEASURE_RULES.takeProfit.at * 100).toFixed(0)}¢`;
  if (!applies) return null;
  if (!tp) return <div className="muted small nowrap">never reached {at} (so far)</div>;
  return (
    <div className="small">
      <span className={`nowrap ${tone(tp.pnl ?? tp.exit.pnl)}`}>
        sold at {at}+: {tp.pnl === null ? `${signedUsd(tp.exit.pnl)} on ${tp.exit.sold.toLocaleString()} sold` : signedUsd(tp.pnl)}
      </span>
      <div className="muted nowrap">
        at {cents(tp.exit.bid)}, {fmtET(tp.exit.at)}
      </div>
      {tp.held > 0 && <div className="muted">{tp.held.toLocaleString()} could not be sold there and are held to the result</div>}
    </div>
  );
}

export function ExitCell({ best, worst, closeTime }: { best: ExitValue | null; worst: ExitValue | null; closeTime: Date | null }) {
  if (!best) return <span className="muted">no price logged since the call</span>;
  const left = closeTime ? timeLeft(closeTime, best.at) : null;
  const note = partialNote(best);
  return (
    <div className="small">
      <span className={`nowrap ${tone(best.pnl)}`}>
        best {signedUsd(best.pnl)}
      </span>
      <div className="muted nowrap">
        at {cents(best.bid)}, {fmtET(best.at)}
      </div>
      {left && <div className="muted nowrap">{left} left then</div>}
      {note && <div className="muted">{note}</div>}
      {worst && (
        <div className={`nowrap ${tone(worst.pnl)}`}>
          worst {signedUsd(worst.pnl)} <span className="muted">at {cents(worst.bid)}</span>
        </div>
      )}
    </div>
  );
}
