import { pct } from "@/lib/num";
import type { CalBin } from "@/rules/measures";

// Calibration for one desk: for each tenth of what we said (the chance of
// YES), how often YES really happened. The market's own price on the same
// calls is binned the same way beside it. On the dashed diagonal, what was
// said and what happened agree. Hover a point for its numbers; the table
// under the chart holds the same numbers.

const cents = (b: CalBin) => `${Math.round(b.lo * 100)} to ${Math.round(b.hi * 100)}%`;

function tip(who: string, b: CalBin): string {
  return `${who}, ${cents(b)}: ${b.n} call${b.n === 1 ? "" : "s"}; said ${pct(b.meanForecast)} on average; YES happened ${pct(b.observed)}`;
}

export function CalibrationChart({ title, ours, market }: { title: string; ours: CalBin[]; market: CalBin[] }) {
  if (ours.length === 0 && market.length === 0) {
    return <div className="note muted">{title}: no results yet, so nothing to draw.</div>;
  }
  const S = 240;
  const pad = { l: 58, r: 14, t: 12, b: 40 };
  const W = pad.l + S + pad.r;
  const H = pad.t + S + pad.b;
  const x = (v: number) => pad.l + v * S;
  const y = (v: number) => pad.t + (1 - v) * S;
  const ticks = [0, 0.25, 0.5, 0.75, 1];
  const maxN = Math.max(1, ...ours.map((b) => b.n), ...market.map((b) => b.n));
  const size = (n: number) => 4 + 4 * Math.sqrt(n / maxN); // radius 4 to 8 px: never under 8 px across
  const path = (bins: CalBin[]) =>
    bins.map((b, i) => `${i ? "L" : "M"}${x(b.meanForecast).toFixed(1)},${y(b.observed).toFixed(1)}`).join(" ");
  // Direct labels at each series' last point, kept inside the plot and clear of each other.
  const inside = (v: number) => Math.min(y(0) - 4, Math.max(y(1) + 12, v));
  const lastOurs = ours[ours.length - 1];
  const lastMarket = market[market.length - 1];
  const oursY = lastOurs ? inside(y(lastOurs.observed) - 10) : 0;
  let marketY = lastMarket ? inside(y(lastMarket.observed) + 18) : 0;
  if (lastOurs && lastMarket && Math.abs(marketY - oursY) < 14) {
    marketY = oursY + 14 > y(0) - 4 ? oursY - 14 : oursY + 14;
  }
  const label = (b: CalBin | undefined, text: string, ly: number) => {
    if (!b) return null;
    const px = x(b.meanForecast);
    const right = px > pad.l + S * 0.7;
    return (
      <text className="label" x={right ? px - 12 : px + 12} y={ly} textAnchor={right ? "end" : "start"}>
        {text}
      </text>
    );
  };

  return (
    <figure className="card" style={{ margin: 0 }}>
      <figcaption>
        <strong>{title}</strong>
      </figcaption>
      <div className="legend">
        <span>
          <svg width="12" height="12" aria-hidden="true">
            <circle cx="6" cy="6" r="5" fill="var(--series-1)" />
          </svg>
          Our probability
        </span>
        <span>
          <svg width="12" height="12" aria-hidden="true">
            <rect x="1.5" y="1.5" width="9" height="9" fill="var(--surface)" stroke="var(--series-2)" strokeWidth="2" />
          </svg>
          The market&apos;s price
        </span>
      </div>
      <svg className="chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Calibration, ${title}`}>
        <g className="grid">
          {ticks.map((t) => (
            <g key={t}>
              <line x1={x(0)} x2={x(1)} y1={y(t)} y2={y(t)} />
              <line x1={x(t)} x2={x(t)} y1={y(0)} y2={y(1)} />
              <text x={pad.l - 6} y={y(t) + 4} textAnchor="end">
                {pct(t)}
              </text>
              <text x={x(t)} y={y(0) + 16} textAnchor="middle">
                {pct(t)}
              </text>
            </g>
          ))}
        </g>
        <line x1={x(0)} y1={y(0)} x2={x(1)} y2={y(1)} stroke="var(--muted)" strokeDasharray="4 4" />
        <text x={pad.l + S / 2} y={H - 4} textAnchor="middle">
          What was said (chance of YES)
        </text>
        <text x={12} y={pad.t + S / 2} textAnchor="middle" transform={`rotate(-90 12 ${pad.t + S / 2})`}>
          How often YES happened
        </text>

        {market.length > 1 && <path d={path(market)} fill="none" stroke="var(--series-2)" strokeWidth={2} />}
        {market.map((b) => {
          const r = size(b.n);
          return (
            <g key={`m${b.lo}`}>
              <title>{tip("Market price", b)}</title>
              <circle cx={x(b.meanForecast)} cy={y(b.observed)} r={12} fill="transparent" />
              <rect
                x={x(b.meanForecast) - r}
                y={y(b.observed) - r}
                width={2 * r}
                height={2 * r}
                fill="var(--surface)"
                stroke="var(--series-2)"
                strokeWidth={2}
              />
            </g>
          );
        })}

        {ours.length > 1 && <path d={path(ours)} fill="none" stroke="var(--series-1)" strokeWidth={2} />}
        {ours.map((b) => (
          <g key={`o${b.lo}`}>
            <title>{tip("Ours", b)}</title>
            <circle cx={x(b.meanForecast)} cy={y(b.observed)} r={12} fill="transparent" />
            <circle
              cx={x(b.meanForecast)}
              cy={y(b.observed)}
              r={size(b.n)}
              fill="var(--series-1)"
              stroke="var(--surface)"
              strokeWidth={2}
            />
          </g>
        ))}
        {label(lastOurs, "Ours", oursY)}
        {label(lastMarket, "Market", marketY)}
      </svg>
      <details>
        <summary className="small">The numbers</summary>
        <div className="table-wrap">
          <table className="small">
            <thead>
              <tr>
                <th>Said</th>
                <th className="num">Calls</th>
                <th className="num">Ours on average</th>
                <th className="num">YES happened</th>
              </tr>
            </thead>
            <tbody>
              {ours.map((b) => (
                <tr key={`t${b.lo}`}>
                  <td>{cents(b)}</td>
                  <td className="num">{b.n}</td>
                  <td className="num">{pct(b.meanForecast)}</td>
                  <td className="num">{pct(b.observed)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <table className="small">
            <thead>
              <tr>
                <th>Market said</th>
                <th className="num">Calls</th>
                <th className="num">Market on average</th>
                <th className="num">YES happened</th>
              </tr>
            </thead>
            <tbody>
              {market.map((b) => (
                <tr key={`u${b.lo}`}>
                  <td>{cents(b)}</td>
                  <td className="num">{b.n}</td>
                  <td className="num">{pct(b.meanForecast)}</td>
                  <td className="num">{pct(b.observed)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </figure>
  );
}
