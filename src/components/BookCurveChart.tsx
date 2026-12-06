import type { BookPoint } from "@/lib/equity";
import { usd } from "@/lib/num";
import { fmtET } from "@/lib/time";

// The paper book over time: settled positions alone (grey steps) and settled
// plus open positions marked at the midpoint then (blue). Display only.
const signed = (n: number) => `${n > 0 ? "+" : n < 0 ? "−" : ""}${usd(Math.abs(n))}`;
const tone = (n: number) => (n > 0 ? "up" : n < 0 ? "down" : "");

export function BookCurveChart({ points }: { points: BookPoint[] }) {
  if (points.length === 0) {
    return <div className="note muted">The paper book has no positions yet, so there is no curve to draw.</div>;
  }
  const now = points[points.length - 1]!;
  const W = 720;
  const H = 220;
  const pad = { l: 52, r: 10, t: 10, b: 24 };
  const t0 = points[0]!.at.getTime();
  const t1 = now.at.getTime();
  const span = Math.max(1, t1 - t0);
  const vals = points.flatMap((p) => [p.total, p.closed]);
  const lo = Math.min(0, ...vals);
  const hi = Math.max(0, ...vals);
  const range = Math.max(1e-9, hi - lo);
  const x = (t: Date) => pad.l + ((t.getTime() - t0) / span) * (W - pad.l - pad.r);
  const y = (v: number) => pad.t + (1 - (v - lo) / range) * (H - pad.t - pad.b);
  let closedPath = `M${pad.l},${y(points[0]!.closed).toFixed(1)}`;
  for (const p of points) closedPath += ` H${x(p.at).toFixed(1)} V${y(p.closed).toFixed(1)}`;
  const totalPath = points.map((p, i) => `${i ? "L" : "M"}${x(p.at).toFixed(1)},${y(p.total).toFixed(1)}`).join(" ");
  const ticks = [lo, lo + range / 2, hi];
  const peak = points.reduce((a, b) => (b.total > a.total ? b : a));
  const trough = points.reduce((a, b) => (b.total < a.total ? b : a));
  return (
    <figure style={{ margin: "0 0 1rem" }}>
      <p className="small" style={{ margin: "0 0 .4rem" }}>
        Now: <strong className={tone(now.total)}>{signed(now.total)}</strong> in all ={" "}
        <span className={tone(now.closed)}>{signed(now.closed)}</span> settled +{" "}
        <span className={tone(now.open)}>{signed(now.open)}</span> on {now.openPositions} open position
        {now.openPositions === 1 ? "" : "s"} if sold at the midpoint.{" "}
        <span className="muted">
          Highest {signed(peak.total)} ({fmtET(peak.at)}); lowest {signed(trough.total)} ({fmtET(trough.at)}).
        </span>
      </p>
      <svg className="chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Paper book profit or loss over time, settled and open">
        <g className="grid">
          {ticks.map((v, i) => (
            <g key={i}>
              <line x1={pad.l} x2={W - pad.r} y1={y(v)} y2={y(v)} />
              <text x={4} y={y(v) + 4}>
                {v < 0 ? "-" : ""}${Math.abs(v).toFixed(0)}
              </text>
            </g>
          ))}
        </g>
        <line x1={pad.l} x2={W - pad.r} y1={y(0)} y2={y(0)} stroke="var(--muted)" strokeDasharray="4 4" />
        <path d={closedPath} fill="none" stroke="var(--muted)" strokeWidth={1.4} />
        <path d={totalPath} fill="none" stroke="var(--accent)" strokeWidth={1.8} />
        <text x={pad.l} y={H - 6}>
          {fmtET(new Date(t0))}
        </text>
        <text x={W - pad.r} y={H - 6} textAnchor="end">
          {fmtET(new Date(t1))}
        </text>
      </svg>
      <figcaption className="muted small">
        <span style={{ color: "var(--accent)" }}>Blue: settled plus open positions</span>, each open position marked at
        our side&apos;s midpoint in the last two-sided price logged by then, less what it cost with the entry fee (no exit
        fee). Grey: settled positions only, after fees. The paper book only; the comparison strategies are never in it.
        Points about every {stepLabel(points)}, plus each settlement.
        {now.unpriced > 0 ? ` ${now.unpriced} open position${now.unpriced === 1 ? " has" : "s have"} no two-sided price yet and count at cost.` : ""}
      </figcaption>
    </figure>
  );
}

function stepLabel(points: BookPoint[]): string {
  if (points.length < 3) return "hour";
  const h = Math.round((points[1]!.at.getTime() - points[0]!.at.getTime()) / 3600_000);
  return h <= 1 ? "hour" : `${h} hours`;
}
