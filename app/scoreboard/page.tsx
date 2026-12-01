import Link from "next/link";
import { deskLabel } from "@/lib/desks";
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
      desk: deskLabel(p.desk),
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

      <h2>Desks: the forecasts</h2>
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
            </tr>
          </thead>
          <tbody>
            {l.desks.length === 0 && (
              <tr>
                <td colSpan={10} className="muted">
                  No calls yet. Lines appear as desks write calls.
                </td>
              </tr>
            )}
            {l.desks.map((d) => (
              <tr key={d.desk}>
                <td>
                  <Link href={`/calls?desk=${encodeURIComponent(d.desk)}`}>{deskLabel(d.desk)}</Link>
                </td>
                <td className="num">{d.calls}</td>
                <td className="num">{d.repeats}</td>
                <td className="num">{d.scored}</td>
                <td className="num">{d.waiting}</td>
                <td className="num">{f4(d.brierOurs)}</td>
                <td className="num">{f4(d.brierMarket)}</td>
                <td className="num">{f4(d.logLossOurs)}</td>
                <td className="num">{f4(d.logLossMarket)}</td>
                <td className="num">{d.baseline ? "ties by design" : d.beatMarket === null ? "none yet" : pct(d.beatMarket)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="muted small">
        Brier score and log loss: lower is better. &quot;Waiting&quot; calls have no result yet. A repeat is counted but
        scored once. Calls a desk makes on the same figure (several rungs of one inflation release, say) rise and fall
        together, so a desk&apos;s line can swing a lot on one release.
      </p>

      <h2>Desks: the paper results</h2>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Desk</th>
              <th className="num">Resolved calls</th>
              <th className="num">Staked at the logged fills</th>
              <th className="num">Profit or loss at the logged fills</th>
              <th className="num">In the paper book: positions</th>
              <th className="num">In the paper book: profit or loss</th>
            </tr>
          </thead>
          <tbody>
            {l.desks.length === 0 && (
              <tr>
                <td colSpan={6} className="muted">
                  No calls yet.
                </td>
              </tr>
            )}
            {l.desks.map((d) => (
              <tr key={d.desk}>
                <td>{deskLabel(d.desk)}</td>
                <td className="num">{d.refResolved}</td>
                <td className="num">{d.refResolved === 0 ? "none yet" : usd(d.refStaked)}</td>
                <td className="num">{d.refResolved === 0 ? "none yet" : usd(d.refPnl)}</td>
                <td className="num">{d.baseline ? "not in the book" : `${d.positionsOpen} open, ${d.positionsClosed} closed`}</td>
                <td className="num">{d.baseline ? "not in the book" : usd(d.pnl)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="muted small">
        &quot;At the logged fills&quot; takes every resolved call at the paper fill recorded on it (about $100 a call,
        limited to the depth shown), after fees. It does not depend on the book settings, so it is the fair number for
        comparing desks with each other and with the baselines. &quot;In the paper book&quot; is the same desk under the
        book settings below.
      </p>
      {l.desks.some((d) => d.baseline) && (
        <p className="muted small">
          The baselines have no view. Each takes the market&apos;s own price as its probability, so its scores equal the
          market&apos;s by design. They differ only in the side they buy: the likelier side, a side picked by a fixed
          hash, or the side against a long shot. Their profit or loss shows what trading with no skill costs after the
          spread and fees. A desk is worth something only if it does better than these.
        </p>
      )}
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
                  {deskLabel(d.desk)}: {n} call{n === 1 ? "" : "s"}, {reason}
                </li>
              )),
            )}
          </ul>
        </>
      )}

      <h2>Paper book</h2>
      <p className="small">
        ${l.book.positionDollars} a position, at most {l.book.maxNewPerDay} new positions a day,{" "}
        {l.book.desks.length ? `desks: ${l.book.desks.map(deskLabel).join(", ")}` : "all desks except the baselines"},{" "}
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
      <EquityChart
        points={l.equity.map((e) => ({ at: e.at, cumulative: e.cumulative }))}
        baseline={(l.benchmarks.find((x) => x.desk === "base.market")?.equity ?? []).map((e) => ({ at: e.at, cumulative: e.cumulative }))}
      />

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
