import { fmtET } from "@/lib/time";

export interface EquityDot {
  at: Date;
  cumulative: number;
}

// Cumulative paper profit or loss, one step per closed position.
export function EquityChart({ points }: { points: EquityDot[] }) {
  if (points.length === 0) {
    return <div className="note muted">No closed positions yet, so there is no curve to draw.</div>;
  }
  const W = 720;
  const H = 220;
  const pad = { l: 52, r: 10, t: 10, b: 24 };
  const t0 = points[0]!.at.getTime();
  const t1 = points[points.length - 1]!.at.getTime();
  const span = Math.max(1, t1 - t0);
  const lo = Math.min(0, ...points.map((p) => p.cumulative));
  const hi = Math.max(0, ...points.map((p) => p.cumulative));
  const range = Math.max(1e-9, hi - lo);
  const x = (t: Date) => pad.l + ((t.getTime() - t0) / span) * (W - pad.l - pad.r);
  const y = (v: number) => pad.t + (1 - (v - lo) / range) * (H - pad.t - pad.b);
  // Step line: the book's value changes when a position closes.
  let d = `M${pad.l},${y(0).toFixed(1)}`;
  for (const p of points) d += ` H${x(p.at).toFixed(1)} V${y(p.cumulative).toFixed(1)}`;
  d += ` H${W - pad.r}`;
  const ticks = [lo, lo + range / 2, hi];
  return (
    <figure style={{ margin: 0 }}>
      <svg className="chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Paper profit or loss over time">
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
        <path d={d} fill="none" stroke="var(--accent)" strokeWidth={1.8} />
        <text x={pad.l} y={H - 6}>
          {fmtET(points[0]!.at)}
        </text>
        <text x={W - pad.r} y={H - 6} textAnchor="end">
          {fmtET(points[points.length - 1]!.at)}
        </text>
      </svg>
      <figcaption className="muted small">
        <span style={{ color: "var(--accent)" }}>Paper book</span>, cumulative profit or loss after fees. The dashed line is
        zero. The &quot;always the market&quot; line arrives with the baselines in step 3.
      </figcaption>
    </figure>
  );
}
