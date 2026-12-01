import { fmtET } from "@/lib/time";

export interface PricePoint {
  t: Date;
  bid: number | null;
  ask: number | null;
}

// A small server-rendered SVG chart of the YES bid and ask over time.
export function PriceChart({ points }: { points: PricePoint[] }) {
  const pts = points.filter((p) => p.bid !== null || p.ask !== null);
  if (pts.length < 2) return <div className="note muted">Not enough snapshots yet to draw a chart.</div>;
  const W = 720;
  const H = 220;
  const pad = { l: 36, r: 10, t: 10, b: 24 };
  const t0 = pts[0]!.t.getTime();
  const t1 = pts[pts.length - 1]!.t.getTime();
  const span = Math.max(1, t1 - t0);
  const x = (t: Date) => pad.l + ((t.getTime() - t0) / span) * (W - pad.l - pad.r);
  const y = (p: number) => pad.t + (1 - p) * (H - pad.t - pad.b);
  const line = (key: "bid" | "ask") =>
    pts
      .filter((p) => p[key] !== null)
      .map((p, i) => `${i === 0 ? "M" : "L"}${x(p.t).toFixed(1)},${y(p[key]!).toFixed(1)}`)
      .join(" ");
  return (
    <figure style={{ margin: 0 }}>
      <svg className="chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Yes bid and ask over time">
        <g className="grid">
          {[0, 0.25, 0.5, 0.75, 1].map((g) => (
            <g key={g}>
              <line x1={pad.l} x2={W - pad.r} y1={y(g)} y2={y(g)} />
              <text x={4} y={y(g) + 4}>
                {Math.round(g * 100)}%
              </text>
            </g>
          ))}
        </g>
        <path d={line("bid")} fill="none" stroke="var(--ok)" strokeWidth={1.6} />
        <path d={line("ask")} fill="none" stroke="var(--bad)" strokeWidth={1.6} />
        <text x={pad.l} y={H - 6}>
          {fmtET(pts[0]!.t)}
        </text>
        <text x={W - pad.r} y={H - 6} textAnchor="end">
          {fmtET(pts[pts.length - 1]!.t)}
        </text>
      </svg>
      <figcaption className="muted small">
        <span style={{ color: "var(--ok)" }}>Yes bid</span> and <span style={{ color: "var(--bad)" }}>yes ask</span>{" "}
        from logged snapshots.
      </figcaption>
    </figure>
  );
}
