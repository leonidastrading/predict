import Link from "next/link";
import { deskLabel } from "@/lib/desks";
import { buildLedger } from "@/lib/ledger";
import { pct, usd } from "@/lib/num";
import { fmtET } from "@/lib/time";
import { CalibrationChart } from "@/components/CalibrationChart";
import { EquityChart } from "@/components/EquityChart";
import { TradeTable, type TradeRow } from "@/components/TradeTable";
import { MEASURE_RULES } from "@/rules/measures";
import { WEATHER_RULES } from "@/desks/data/weatherRules";
import { latestWeatherReplay } from "@/jobs/weatherReplay";
import { RULES_FROZEN, freezeBlockers, rulesVersion } from "@/rules/version";
import { VENUE_LABEL, type Venue } from "@/venues/types";
import type { DeskLine } from "@/lib/ledger";

export const dynamic = "force-dynamic";

const f4 = (n: number | null) => (n === null ? "none yet" : n.toFixed(4));
/** Dollars per contract as signed cents: 0.034 -> "+3.4¢". */
const cents = (v: number | null) => (v === null ? "none yet" : `${v >= 0 ? "+" : "-"}${Math.abs(v * 100).toFixed(1)}¢`);

function luckText(d: DeskLine): string {
  if (!d.luck) return d.luckNote;
  const l = d.luck;
  return `${l.verdict}: random sides did at least as well in ${pct(l.share)} of ${l.tries.toLocaleString("en-US")} tries (${l.groups} separate event${l.groups === 1 ? "" : "s"}, ${l.calls} call${l.calls === 1 ? "" : "s"})`;
}

export default async function ScoreboardPage() {
  const replay = await latestWeatherReplay();
  const l = await buildLedger({ exits: true });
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

      <h2>Desks: hits, the closing line and luck</h2>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Desk</th>
              <th className="num">Hit rate</th>
              <th className="num">Closing line value</th>
              <th className="num">Closed above what we paid</th>
              <th className="num">Move so far (still open)</th>
              <th>Luck test</th>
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
                <td className="num">{d.hitRate === null ? "none yet" : `${pct(d.hitRate)} of ${d.scored}`}</td>
                <td className="num">{d.clvCalls === 0 ? "none yet" : `${cents(d.clvMean)} (${d.clvCalls})`}</td>
                <td className="num">{d.clvBeat === null ? "none yet" : pct(d.clvBeat)}</td>
                <td className="num">{d.moveCalls === 0 ? "none yet" : `${cents(d.moveMean)} (${d.moveCalls})`}</td>
                <td className="small">{luckText(d)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="muted small">
        Hit rate: the share of scored calls whose side won. Closing line value: our side&apos;s midpoint in the last
        two-sided price logged before the market closed, less what we paid, in cents a contract, before fees. Above zero
        means the market closed where we were heading. &quot;Move so far&quot; is the same yardstick on markets still
        open, at the latest logged price; it is not final. These prices are read after the call and only measure it;
        they never change it. Luck test: random sides on the same calls, at the prices and depth logged on them, after
        fees. Calls on one release, one station and day, or one event share a coin, so forty rungs of one release count
        as one bet. It gives a verdict only with at least {MEASURE_RULES.luckTest.minGroups} separate events.
      </p>

      <h2>Calibration</h2>
      <p className="small muted">
        For each tenth of what a desk said, how often YES happened. Points on the dashed line mean the chances were
        right. The market&apos;s price on the same calls is drawn the same way, so the two can be compared. Bigger points
        stand for more calls. The baselines are left out: their probability is the market&apos;s price.
      </p>
      {l.desks.filter((d) => d.scored > 0 && !d.baseline).length === 0 ? (
        <div className="note muted">No results yet. The charts fill in as markets settle.</div>
      ) : (
        <div className="smallmultiples">
          {l.desks
            .filter((d) => d.scored > 0 && !d.baseline)
            .map((d) => (
              <CalibrationChart key={d.desk} title={deskLabel(d.desk)} ours={d.calibration.ours} market={d.calibration.market} />
            ))}
        </div>
      )}

      <h2>Does it hold up? The earlier and the later half</h2>
      {l.desks.every((d) => d.halves === null) ? (
        <div className="note muted">
          A desk needs at least {MEASURE_RULES.halves.minCalls} scored calls before its results are split in two.
        </div>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Desk</th>
                <th>Half</th>
                <th className="num">Calls</th>
                <th>Made</th>
                <th className="num">Brier, ours</th>
                <th className="num">Brier, market</th>
                <th className="num">Beat the market</th>
                <th className="num">Hit rate</th>
                <th className="num">Profit or loss at the logged fills</th>
              </tr>
            </thead>
            <tbody>
              {l.desks.flatMap((d) =>
                d.halves
                  ? (["earlier", "later"] as const).map((h) => {
                      const x = d.halves![h];
                      return (
                        <tr key={`${d.desk}-${h}`}>
                          <td>{deskLabel(d.desk)}</td>
                          <td>{h}</td>
                          <td className="num">{x.calls}</td>
                          <td className="small">
                            {fmtET(x.from)} to {fmtET(x.to)}
                          </td>
                          <td className="num">{f4(x.brierOurs)}</td>
                          <td className="num">{f4(x.brierMarket)}</td>
                          <td className="num">{d.baseline ? "ties by design" : pct(x.beatMarket)}</td>
                          <td className="num">{pct(x.hitRate)}</td>
                          <td className="num">{x.refStaked > 0 ? usd(x.refPnl) : "none"}</td>
                        </tr>
                      );
                    })
                  : [],
              )}
            </tbody>
          </table>
        </div>
      )}
      <p className="muted small">
        Scored calls in the order they were made, split into two equal halves. An edge that is real should show in both.
      </p>

      <h2>Weather: replay before calls are turned back on</h2>
      <WeatherReplayBlock replay={replay} />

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
      <h2>Taking profit at {(MEASURE_RULES.takeProfit.at * 100).toFixed(0)}¢ against holding</h2>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Desk</th>
              <th className="num">Calls with a result</th>
              <th className="num">Reached {(MEASURE_RULES.takeProfit.at * 100).toFixed(0)}¢ and sold</th>
              <th className="num">Taking profit</th>
              <th className="num">Holding to the result</th>
              <th className="num">Difference</th>
              <th className="num">Sold, result not in yet</th>
            </tr>
          </thead>
          <tbody>
            {l.desks.filter((d) => d.takeProfit && (d.takeProfit.calls > 0 || d.takeProfit.soldWaiting > 0)).length === 0 && (
              <tr>
                <td colSpan={7} className="muted">
                  No calls with a result that the rule applies to yet.
                </td>
              </tr>
            )}
            {l.desks
              .filter((d) => d.takeProfit && (d.takeProfit.calls > 0 || d.takeProfit.soldWaiting > 0))
              .map((d) => {
                const t = d.takeProfit!;
                const diff = Math.round((t.pnl - t.holdPnl) * 100) / 100;
                return (
                  <tr key={d.desk}>
                    <td>{deskLabel(d.desk)}</td>
                    <td className="num">{t.calls}</td>
                    <td className="num">{t.triggered}</td>
                    <td className="num">{t.calls ? usd(t.pnl) : "none yet"}</td>
                    <td className="num">{t.calls ? usd(t.holdPnl) : "none yet"}</td>
                    <td className={`num ${diff > 0 ? "up" : diff < 0 ? "down" : ""}`}>{t.calls ? `${diff > 0 ? "+" : diff < 0 ? "−" : ""}${usd(Math.abs(diff))}` : ""}</td>
                    <td className="num">{t.soldWaiting}</td>
                  </tr>
                );
              })}
          </tbody>
        </table>
      </div>
      <p className="muted small">
        A rule set in advance, compared after the fact: {MEASURE_RULES.takeProfit.rule}. It counts only calls bought
        below {(MEASURE_RULES.takeProfit.at * 100).toFixed(0)}¢ (not the cross-venue spread desk, whose two legs are one
        locked pair), each at its logged fill, after fees. A call that never reached{" "}
        {(MEASURE_RULES.takeProfit.at * 100).toFixed(0)}¢ counts the same both ways. It never changes a call, a score or
        the paper book.
      </p>
      {l.desks.some((d) => d.baseline) && (
        <p className="muted small">
          The baselines have no view. Each takes the market&apos;s own price as its probability, so its scores equal the
          market&apos;s by design. They differ only in the side they buy: the likelier side, a side picked by a fixed
          hash, or the side against a long shot. The random pick is matched to our own calls: for each one, a market in the same
          category with a similar time to close, priced between 35¢ and 65¢. None of them calls when its fill would
          average more than 2¢ above the best price shown. Their profit or loss shows what trading with no skill costs after the
          spread and fees. A desk is worth something only if it does better than these.
        </p>
      )}
      {l.desks.some((d) => d.desk === "gap") && (
        <p className="muted small">
          A note on the cross-venue spread desk: its probability is the average of the two venues&apos; prices, so on every pair it beats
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
        Starting with {usd(l.book.startingCash, 0)} of paper cash; ${l.book.positionDollars} a position, at most{" "}
        {l.book.maxNewPerDay} new positions a day
        {l.book.maxOpen > 0 ? `, at most ${l.book.maxOpen} open at once` : ""}
        {l.book.maxPerRelease > 0 ? `, at most ${usd(l.book.maxPerRelease, 0)} open on one release or event` : ""}
        {l.book.minEdge > 0 ? `, only calls with an edge of at least ${(l.book.minEdge * 100).toFixed(1)}¢ a contract` : ""},{" "}
        {l.book.desks.length ? `desks: ${l.book.desks.map(deskLabel).join(", ")}` : "all desks except the baselines"},{" "}
        {l.book.categories.length ? `categories: ${l.book.categories.join(", ")}` : "all categories"}. These are settings,
        not rules: change them in <Link href="/settings">Settings</Link> and the book is re-run from the same calls.
      </p>
      <div className="grid">
        <div className="card">
          <div className="stat">{usd(l.totals.pnl)}</div>
          <div className="muted small">
            profit or loss after fees, closed positions
            {l.totals.returnOnStart !== null ? ` (${pct(l.totals.returnOnStart, 1)} of the starting cash)` : ""}
          </div>
        </div>
        <div className="card">
          <div className="stat">{usd(l.totals.cash)}</div>
          <div className="muted small">paper cash now, with open positions at what they cost</div>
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
        <a href="/api/export/book">paper book</a> · <a href="/api/export/scoreboard">scoreboard</a> ·{" "}
        <a href="/api/export/calibration">calibration</a> (CSV). As of {fmtET(l.asOf)}.
      </p>
    </>
  );
}

function WeatherReplayBlock({ replay }: { replay: Awaited<ReturnType<typeof latestWeatherReplay>> }) {
  const status = WEATHER_RULES.makeCalls ? "Weather calls are on." : "Weather calls are stopped since December 14, 2026.";
  if (!replay) {
    return (
      <p className="muted">
        {status} The replay runs once a day, around the middle of the day, and has not run yet.
      </p>
    );
  }
  const b = (x: number | null) => (x === null ? "none" : x.toFixed(3));
  const line = (name: string, s: { calls: number; won: number; staked: number; fees: number; pnl: number }) => (
    <tr key={name}>
      <td>{name}</td>
      <td className="num">{s.calls}</td>
      <td className="num">{s.calls ? pct(s.won / s.calls) : "none"}</td>
      <td className="num">{usd(s.staked)}</td>
      <td className="num">{usd(s.fees)}</td>
      <td className="num">{usd(s.pnl)}</td>
    </tr>
  );
  return (
    <>
      <p>
        {status} Every settled weather market already logged, looked at again {"24 and 12"} hours before its day began,
        with only what was known then: the forecasts first seen by then, the readings logged by then, and the last price
        logged in the day before (a full order book where one was read, otherwise the venue&apos;s best bid and ask). Last run {fmtET(new Date(replay.ranAt))}; days {replay.firstDay ?? "none"} to{" "}
        {replay.lastDay ?? "none"}; {replay.scored} of {replay.views} looks at {replay.markets} markets scored.
      </p>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Chance from</th>
              <th className="num">Brier score (lower is better)</th>
            </tr>
          </thead>
          <tbody>
            <tr><td>The market&apos;s price</td><td className="num">{b(replay.brier.market)}</td></tr>
            <tr><td>First version of the estimate (as it ran December 9 to 14)</td><td className="num">{b(replay.brier.first)}</td></tr>
            <tr><td>Second version (current)</td><td className="num">{b(replay.brier.second)}</td></tr>
          </tbody>
        </table>
      </div>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Calls it would have made</th>
              <th className="num">Calls</th>
              <th className="num">Won</th>
              <th className="num">Staked</th>
              <th className="num">Fees</th>
              <th className="num">Result after fees</th>
            </tr>
          </thead>
          <tbody>
            {line("First version", replay.calls.first)}
            {line("Second version", replay.calls.second)}
          </tbody>
        </table>
      </div>
      <p className="muted small">
        {replay.secondBeatsMarket
          ? "The second version beats the market's prices here (a lower Brier score, and its calls made money after fees). Calls stay stopped until the owner turns them on."
          : "The second version does not beat the market's prices here yet, so weather calls stay stopped."}{" "}
        The Brier score is the average squared miss of a chance against what happened. Fee terms are the ones logged now.
      </p>
    </>
  );
}
