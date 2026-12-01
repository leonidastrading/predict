import Link from "next/link";
import { buildLedger } from "@/lib/ledger";
import { pct, usd } from "@/lib/num";
import { fmtET } from "@/lib/time";
import { EquityChart } from "@/components/EquityChart";
import { TradeTable, type TradeRow } from "@/components/TradeTable";
import { RULES_FROZEN, freezeBlockers, rulesVersion } from "@/rules/version";
import { VENUE_LABEL, type Venue } from "@/venues/types";

export const dynamic = "force-dynamic";

const f4 = (n: number | null) => (n === null ? "none yet" : n.toFixed(4));

export default async function ScoreboardPage() {
  const l = await buildLedger();
  const blockers = freezeBlockers();
  const rows: TradeRow[] = [...l.positions]
    .sort((a, b) => b.openedAt.getTime() - a.openedAt.getTime())
    .slice(0, 500)
    .map((p) => ({
      key: p.key,
      desk: p.desk,
      category: p.category,
      status: p.status,
      opened: fmtET(p.openedAt),
      openedMs: p.openedAt.getTime(),
      closed: p.closedAt ? fmtET(p.closedAt) : null,
      legs: p.legs.map((leg) => ({
        callId: leg.callId,
        venue: VENUE_LABEL[leg.venue as Venue] ?? leg.venue,
        title: leg.title,
        side: leg.side.toUpperCase(),
        contracts: leg.contracts,
        avgPrice: leg.avgPrice === null ? "none" : pct(leg.avgPrice, 1),
        outcome: leg.outcome,
      })),
      staked: p.cost + p.fees,
      fees: p.fees,
      pnl: p.pnl,
    }));
  const skippedBy = new Map<string, number>();
  for (const s of l.skipped) skippedBy.set(s.reason, (skippedBy.get(s.reason) ?? 0) + 1);

  return (
    <>
      <h1>Scoreboard</h1>
      <p className="lead">
        Each desk on its own line. The main measure is whether our probability beat the market&apos;s own price at the
        moment of the call. Every number on this page, on Calls and in the exports comes from one ledger.
      </p>
      <div className="note small">
        {RULES_FROZEN ? "The rules are frozen." : "The rules are not frozen yet, so every call here is a trial."} Rules
        version <span className="mono">{rulesVersion()}</span>.
        {blockers.length > 0 && <> Before a freeze: {blockers.join(" ")}</>}
      </div>

      <h2>Desks</h2>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Desk</th>
              <th className="num">Calls</th>
              <th className="num">Repeats</th>
              <th className="num">Scored</th>
              <th className="num">Waiting</th>
              <th className="num">Brier, ours</th>
              <th className="num">Brier, market</th>
              <th className="num">Log loss, ours</th>
              <th className="num">Log loss, market</th>
              <th className="num">Beat the market</th>
              <th className="num">Paper profit or loss</th>
            </tr>
          </thead>
          <tbody>
            {l.desks.length === 0 && (
              <tr>
                <td colSpan={11} className="muted">
                  No calls yet. Lines appear as desks write calls.
                </td>
              </tr>
            )}
            {l.desks.map((d) => (
              <tr key={d.desk}>
                <td>
                  <Link href={`/calls?desk=${encodeURIComponent(d.desk)}`}>{d.desk}</Link>
                </td>
                <td className="num">{d.calls}</td>
                <td className="num">{d.repeats}</td>
                <td className="num">{d.scored}</td>
                <td className="num">{d.waiting}</td>
                <td className="num">{f4(d.brierOurs)}</td>
                <td className="num">{f4(d.brierMarket)}</td>
                <td className="num">{f4(d.logLossOurs)}</td>
                <td className="num">{f4(d.logLossMarket)}</td>
                <td className="num">{d.beatMarket === null ? "none yet" : pct(d.beatMarket)}</td>
                <td className="num">{usd(d.pnl)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="muted small">
        Brier score and log loss: lower is better. &quot;Waiting&quot; calls have no result yet. A repeat is counted but
        scored once.
      </p>
      {l.desks.some((d) => d.desk === "gap") && (
        <p className="muted small">
          A note on the gap desk: its probability is the average of the two venues&apos; prices, so on every pair it beats
          one venue&apos;s price and loses to the other&apos;s. Its Brier and log-loss lines will sit close to the
          market&apos;s by construction. The real test for this desk is the paper profit or loss, and whether the two
          venues really did settle the same way.
        </p>
      )}
      {l.desks.some((d) => Object.keys(d.unscored).length > 0) && (
        <>
          <h2>Calls that are not scored, and why</h2>
          <ul className="small">
            {l.desks.flatMap((d) =>
              Object.entries(d.unscored).map(([reason, n]) => (
                <li key={`${d.desk}-${reason}`}>
                  {d.desk}: {n} call{n === 1 ? "" : "s"}, {reason}
                </li>
              )),
            )}
          </ul>
        </>
      )}

      <h2>Paper book</h2>
      <p className="small">
        ${l.book.positionDollars} a position, at most {l.book.maxNewPerDay} new positions a day,{" "}
        {l.book.desks.length ? `desks: ${l.book.desks.join(", ")}` : "all desks"},{" "}
        {l.book.categories.length ? `categories: ${l.book.categories.join(", ")}` : "all categories"}. These are settings,
        not rules: change them in <Link href="/settings">Settings</Link> and the book is re-run from the same calls.
      </p>
      <div className="grid">
        <div className="card">
          <div className="stat">{usd(l.totals.pnl)}</div>
          <div className="muted small">profit or loss after fees, closed positions</div>
        </div>
        <div className="card">
          <div className="stat">
            {l.totals.open} open · {l.totals.closed} closed
          </div>
          <div className="muted small">positions</div>
        </div>
        <div className="card">
          <div className="stat">{usd(l.totals.fees)}</div>
          <div className="muted small">fees paid on paper</div>
        </div>
      </div>
      <h2>Equity curve</h2>
      <EquityChart points={l.equity.map((e) => ({ at: e.at, cumulative: e.cumulative }))} />

      <h2>Trades</h2>
      <TradeTable rows={rows} />
      {skippedBy.size > 0 && (
        <p className="muted small">
          Ideas the book did not take: {[...skippedBy.entries()].map(([r, n]) => `${n} (${r})`).join("; ")}.
        </p>
      )}
      <p className="small">
        Downloads: <a href="/api/export/calls">calls</a> · <a href="/api/export/ledger">ledger</a> ·{" "}
        <a href="/api/export/book">paper book</a> (CSV). As of {fmtET(l.asOf)}.
      </p>
    </>
  );
}
