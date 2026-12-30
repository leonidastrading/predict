import Link from "next/link";
import { Pager } from "@/components/Pager";
import { pageOf } from "@/lib/paging";
import { pct, usd } from "@/lib/num";
import { fmtET } from "@/lib/time";
import { ODDS_RULES } from "@/desks/odds/rules";
import { loadOdds, oddsStatus, summarizeOdds, whatIfPnl, type OddsLine } from "@/desks/odds/score";
import { VENUE_LABEL } from "@/venues/types";

export const dynamic = "force-dynamic";

const PAGE_SIZE = 50;
type SP = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";
const f3 = (n: number | null) => (n === null ? "none yet" : n.toFixed(3));
const signed3 = (n: number) => `${n > 0 ? "+" : n < 0 ? "−" : ""}${Math.abs(n).toFixed(3)}`;

function LineCells({ l }: { l: OddsLine }) {
  return (
    <>
      <td className="num">{l.scored}</td>
      <td className="num">{f3(l.brierAi)}</td>
      <td className="num">{f3(l.brierMarket)}</td>
      <td className="num">{f3(l.brierBlend)}</td>
      <td className="num">{l.bets}</td>
      <td className="num">{l.bets ? pct(l.won / l.bets) : "none yet"}</td>
      <td className="num">{l.bets ? usd(l.staked) : "none yet"}</td>
      <td className="num">{l.bets ? usd(l.pnl) : "none yet"}</td>
    </>
  );
}

export default async function OddsPage({ searchParams }: { searchParams: Promise<SP> }) {
  const sp = await searchParams;
  const now = new Date();
  const rows = await loadOdds();
  const s = summarizeOdds(rows, now);
  const info = pageOf(rows.length, one(sp.page), PAGE_SIZE);
  const shown = rows.slice(info.from ? info.from - 1 : 0, info.to);
  const a = s.all;
  return (
    <>
      <h1>AI odds</h1>
      <p className="lead">
        A test, not a desk: can the AI&apos;s own odds beat the market&apos;s price? It makes no calls and never touches
        the paper book.
      </p>
      <div className="note" style={{ marginBottom: 12 }}>
        <strong>{s.verdict}</strong>
      </div>
      <div className="grid">
        <div className="card">
          <div className="stat">{s.total}</div>
          <div className="muted small">forecasts logged, at most {ODDS_RULES.perDay} a day</div>
        </div>
        <div className="card">
          <div className="stat">{a.scored}</div>
          <div className="muted small">
            scored; {s.waitingToClose} waiting to close, {s.waitingForResult} waiting for a result
            {s.notScored > 0 ? `, ${s.notScored} did not settle yes or no` : ""}
          </div>
        </div>
        <div className="card">
          <div className="stat">{a.bets ? usd(a.pnl) : "none yet"}</div>
          <div className="muted small">what-if bets after fees ({a.bets} settled); not in the paper book</div>
        </div>
        <div className="card">
          <div className="stat">{usd(s.costUsd)}</div>
          <div className="muted small">spent on AI for this test so far</div>
        </div>
      </div>

      <h2>AI against the market</h2>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Category</th>
              <th className="num">Logged</th>
              <th className="num">Scored</th>
              <th className="num">Brier, AI</th>
              <th className="num">Brier, market</th>
              <th className="num">Brier, half and half</th>
              <th className="num">What-if bets</th>
              <th className="num">Won</th>
              <th className="num">Staked</th>
              <th className="num">Result after fees</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>
                <strong>All</strong>
              </td>
              <td className="num">{s.total}</td>
              <LineCells l={a} />
            </tr>
            {s.byCategory.map((c) => (
              <tr key={c.category}>
                <td>{c.category}</td>
                <td className="num">{c.logged}</td>
                <LineCells l={c.line} />
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="muted small">
        The Brier score is the average squared miss of a chance against what happened: lower is better.
        {a.gain !== null && (
          <>
            {" "}
            The AI&apos;s gain over the market is {signed3(a.gain)} (above zero means the AI was closer)
            {a.gainRange && a.scored >= 30 ? `, likely between ${signed3(a.gainRange[0])} and ${signed3(a.gainRange[1])}` : ""}.
          </>
        )}{" "}
        With this many categories, one or two will look good by luck; the verdict uses all of them together.
      </p>

      <h2>How the test works</h2>
      <ul className="small">
        <li>
          Each day a fixed rule draws open markets that close within {ODDS_RULES.maxDaysToClose} days: one per event,
          categories taking turns, priced between {pct(ODDS_RULES.midRange[0])} and {pct(ODDS_RULES.midRange[1])}.
        </li>
        <li>
          The live order book is read first. Then the AI reads the rules, searches the web up to {ODDS_RULES.ai.maxSearches}{" "}
          times, and gives its own chance. It is not shown the price, and sites that show odds are left out of its
          searches. It saw some odds anyway on {s.sawMarketOdds} of {s.total} forecast{s.total === 1 ? "" : "s"}.
        </li>
        <li>
          The events have not happened yet when it is asked, so it cannot already know the answer.
        </li>
        <li>
          A what-if bet is what the AI&apos;s odds would have bought at that order book: ${ODDS_RULES.whatIf.stake} when its
          edge after fees is at least {(ODDS_RULES.whatIf.minEdge * 100).toFixed(0)}¢ a contract.
        </li>
        <li>
          A forecast is scored after the close time known when it was made, even if its market settles sooner. Counting
          early finishers would tilt the score.
        </li>
        <li>
          The bar was set before the first forecast: at least {ODDS_RULES.score.minScored} scored, and the AI ahead of the
          market across the whole likely range.
        </li>
      </ul>

      <h2>Forecasts</h2>
      {rows.length === 0 ? (
        <p className="muted">None yet. The first are logged after {ODDS_RULES.afterHourET}:00 AM ET.</p>
      ) : (
        <>
          <p className="small">
            {info.from} to {info.to} of {info.total}, newest first. <a href="/api/export/odds">Download all (CSV)</a>
            {s.otherVersions > 0 ? `. ${s.otherVersions} made under an earlier version are listed but not scored above.` : ""}
          </p>
          <Pager info={info} base="/odds" params={{}} />
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Logged</th>
                  <th>Market</th>
                  <th className="num">AI</th>
                  <th className="num">Market</th>
                  <th>Why</th>
                  <th>What-if bet</th>
                  <th>Result</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((r) => {
                  const st = oddsStatus(r, now);
                  const yesNo = r.outcome === "yes" || r.outcome === "no" ? r.outcome : null;
                  return (
                    <tr key={r.id}>
                      <td className="small">{fmtET(r.madeAt)}</td>
                      <td>
                        <Link href={`/markets/${r.venue}/${encodeURIComponent(r.marketId)}`}>{r.title}</Link>
                        <div className="muted small">
                          {r.subtitle ? `${r.subtitle} · ` : ""}
                          {VENUE_LABEL[r.venue]} · {r.category} · closes {fmtET(r.closeTime)}
                        </div>
                      </td>
                      <td className="num">{pct(r.ourProbYes)}</td>
                      <td className="num">{pct(r.marketProbYes)}</td>
                      <td className="small">
                        {r.why}
                        <div className="muted">
                          Confidence: {r.confidence} · {r.searches} search{r.searches === 1 ? "" : "es"}
                          {r.sawMarketOdds ? " · saw some odds" : ""}
                        </div>
                      </td>
                      <td className="small">
                        {r.whatIf ? `${r.whatIf.side.toUpperCase()} at ${(r.whatIf.avgPrice * 100).toFixed(1)}¢, ${usd(r.whatIf.cost + r.whatIf.fee)}` : "none"}
                      </td>
                      <td className="small">
                        {yesNo ? yesNo.toUpperCase() : (r.outcome ?? "")}
                        {yesNo && r.whatIf ? ` · ${usd(whatIfPnl(r.whatIf, yesNo))}` : ""}
                        {st !== "scored" && <div className="muted">{yesNo ? `counted after ${fmtET(r.closeTime)}` : st}</div>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <Pager info={info} base="/odds" params={{}} />
        </>
      )}
    </>
  );
}
