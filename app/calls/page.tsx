import { deskLabel } from "@/lib/desks";
import Link from "next/link";
import { marketClosed, statusOf } from "@/lib/callStatus";
import { buildLedger } from "@/lib/ledger";
import { loadBookCurve } from "@/lib/equity";
import { BookCurveChart } from "@/components/BookCurveChart";
import { pct } from "@/lib/num";
import { fmtET, timeLeft } from "@/lib/time";
import { VENUE_LABEL } from "@/venues/types";
import { ExitCell, TakeProfitNote, signedUsd } from "@/components/ExitCell";
import { Pager } from "@/components/Pager";
import { pageOf } from "@/lib/paging";

const PAGE_SIZE = 100;

export const dynamic = "force-dynamic";

type SP = Record<string, string | string[] | undefined>;

const NOW_LABEL = { settled: "settled", "at close": "at the close", latest: "latest price" } as const;
const cents = (p: number) => `${(p * 100).toFixed(1)}¢`;
const signedCents = (p: number) => `${p > 0 ? "+" : p < 0 ? "−" : ""}${Math.abs(p * 100).toFixed(1)}¢`;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";

export default async function CallsPage({ searchParams }: { searchParams: Promise<SP> }) {
  const sp = await searchParams;
  const desk = one(sp.desk);
  const show = one(sp.show) || "all";
  const ledger = await buildLedger({ exits: true });
  const now = new Date();
  const curve = await loadBookCurve(ledger, now);
  const desks = [...new Set(ledger.calls.map((c) => c.desk))].sort();
  let rows = [...ledger.calls].reverse();
  if (desk) rows = rows.filter((c) => c.desk === desk);
  if (show === "first") rows = rows.filter((c) => c.repeatOf === null);
  if (show === "scored") rows = rows.filter((c) => c.score.scored);
  if (show === "waiting") rows = rows.filter((c) => c.score.reason === "not resolved yet");
  if (show === "closed") rows = rows.filter((c) => marketClosed(c, now));
  if (show === "open") rows = rows.filter((c) => !marketClosed(c, now));
  if (show === "unscored") rows = rows.filter((c) => !c.score.scored && c.score.reason !== "not resolved yet");
  const info = pageOf(rows.length, one(sp.page), PAGE_SIZE);
  rows = rows.slice(info.from ? info.from - 1 : 0, info.to);
  const filters = { desk, show: show === "all" ? "" : show };
  // The paper book's holding from each call, marked at our side's price now (before any exit fee).
  const held = new Map<number, { contracts: number; pnl: number | null; open: boolean }>();
  const byId = new Map(ledger.calls.map((c) => [c.id, c]));
  for (const p of ledger.positions) {
    for (const leg of p.legs) {
      const c = byId.get(leg.callId);
      const mark = leg.payout !== null ? leg.payout : c?.nowPrice != null ? leg.contracts * c.nowPrice : null;
      held.set(leg.callId, { contracts: leg.contracts, pnl: mark === null ? null : mark - leg.cost - leg.fee, open: p.status === "open" });
    }
  }

  return (
    <>
      <h1>Calls</h1>
      <p className="lead">
        Every call as it was logged. A call is never edited or deleted; corrections are added as separate notes. Until the
        rules are frozen, every call is a trial.
      </p>
      <h2>Paper book over time</h2>
      <BookCurveChart points={curve} />
      <form className="filters" method="get">
        <label>
          Desk
          <select name="desk" defaultValue={desk}>
            <option value="">All desks</option>
            {desks.map((d) => (
              <option key={d} value={d}>
                {deskLabel(d)}
              </option>
            ))}
          </select>
        </label>
        <label>
          Show
          <select name="show" defaultValue={show}>
            <option value="all">All calls</option>
            <option value="first">First calls only (no repeats)</option>
            <option value="closed">Closed markets only</option>
            <option value="open">Open markets only</option>
            <option value="scored">Scored</option>
            <option value="waiting">Waiting for a result</option>
            <option value="unscored">Not scored, with the reason</option>
          </select>
        </label>
        <button type="submit">Filter</button>
        <a className="small" href="/api/export/calls">
          Download all calls (CSV)
        </a>
        <a className="small" href="/feed.xml">
          RSS feed (calls and results)
        </a>
      </form>
      <p className="muted small">
        {info.total === 0 ? "No calls match." : `Calls ${info.from.toLocaleString()} to ${info.to.toLocaleString()} of ${info.total.toLocaleString()}, newest first.`}
      </p>
      <Pager info={info} base="/calls" params={filters} />
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>When</th>
              <th>Desk</th>
              <th>Market</th>
              <th>Side</th>
              <th className="num">Ours</th>
              <th className="num">Market</th>
              <th className="num">Edge after fees</th>
              <th className="num">Entry</th>
              <th className="num">Now</th>
              <th className="num">Up or down, a contract</th>
              <th>If sold early (known only afterwards)</th>
              <th>Time left to the close</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && (
              <tr>
                <td colSpan={13} className="muted">
                  No calls yet. The cross-venue spread desk writes calls once pairs are confirmed and a spread survives both
                  venues&apos; fees.
                </td>
              </tr>
            )}
            {rows.map((c) => {
              const st = statusOf(c);
              return (
                <tr key={c.id}>
                  <td className="small">
                    <Link href={`/calls/${c.id}`}>{fmtET(c.madeAt)}</Link>
                  </td>
                  <td>{deskLabel(c.desk)}</td>
                  <td>
                    {c.title}
                    <div className="muted small">
                      {VENUE_LABEL[c.venue]}
                      {c.repeatOf !== null && (
                        <>
                          {" · "}
                          <Link href={`/calls/${c.repeatOf}`}>repeat of call {c.repeatOf}</Link>
                        </>
                      )}
                      {c.repeats > 0 && ` · repeated ${c.repeats} time${c.repeats === 1 ? "" : "s"}`}
                    </div>
                  </td>
                  <td>{c.side.toUpperCase()}</td>
                  <td className="num">{pct(c.ourProbYes, 1)}</td>
                  <td className="num">{c.yesMid === null ? "none" : pct(c.yesMid, 1)}</td>
                  <td className="num">{c.edgeAfterFees === null ? "none" : `${(c.edgeAfterFees * 100).toFixed(1)}¢`}</td>
                  <td className="num">{c.entryPrice === null ? <span className="muted">nothing to buy</span> : cents(c.entryPrice)}</td>
                  <td className="num nowrap">
                    {c.nowPrice === null ? (
                      <span className="muted">no price yet</span>
                    ) : (
                      <>
                        {cents(c.nowPrice)}
                        <div className="muted small">{NOW_LABEL[c.nowBasis!]}</div>
                      </>
                    )}
                  </td>
                  <td className="num">
                    {c.pnlPerContract === null ? (
                      <span className="muted">none</span>
                    ) : (
                      <span className={`nowrap ${c.pnlPerContract > 0 ? "up" : c.pnlPerContract < 0 ? "down" : ""}`}>{signedCents(c.pnlPerContract)}</span>
                    )}
                    {held.has(c.id) && (
                      <div className="small">
                        {held.get(c.id)!.pnl === null ? (
                          <span className="muted">in the book</span>
                        ) : (
                          <span className={held.get(c.id)!.pnl! > 0 ? "up" : held.get(c.id)!.pnl! < 0 ? "down" : ""}>
                            book {signedUsd(held.get(c.id)!.pnl!)}
                            {held.get(c.id)!.open ? " if sold now" : ""}
                          </span>
                        )}
                      </div>
                    )}
                  </td>
                  <td>
                    {c.repeatOf !== null ? (
                      <span className="muted small">see the first call</span>
                    ) : !c.fillPossible ? (
                      <span className="muted small">no fill</span>
                    ) : (
                      <>
                        <ExitCell best={c.bestExit} worst={c.worstExit} closeTime={c.currentCloseTime} />
                        <TakeProfitNote tp={c.takeProfit} applies={c.takeProfitApplies} />
                      </>
                    )}
                  </td>
                  <td className="small nowrap">
                    {c.currentCloseTime === null ? (
                      <span className="muted">not known</span>
                    ) : (
                      <>
                        {timeLeft(c.currentCloseTime, now) ?? "closed"}
                        <div className="muted">{fmtET(c.currentCloseTime)}</div>
                      </>
                    )}
                  </td>
                  <td>
                    <span className={`chip ${st.tone}`}>{st.text}</span>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <Pager info={info} base="/calls" params={filters} />
      <p className="muted small">
        &quot;Ours&quot; and &quot;Market&quot; are the
        probability of YES: ours, and the market&apos;s mid price at the moment of the call. &quot;Time left&quot; counts
        down to the market&apos;s close as the venue lists it now; the result can come some time after the close.
        &quot;Entry&quot; is what our side cost at the call (the average fill, else the best ask). &quot;Now&quot; is our
        side&apos;s price: what it paid out once settled, else the midpoint just before the close, else the latest
        midpoint. &quot;Up or down&quot; is the difference, per contract and before fees; for calls the paper book
        holds, it also shows the book&apos;s dollars after the entry fee (for an open holding, as if sold at the midpoint
        now, before any exit fee). &quot;If sold early&quot; sells the call&apos;s whole paper fill into our side&apos;s bids
        at the best and the worst moment logged between the call and the close, after the buying and the selling fee; the
        time left is to the close as listed now. These are shown after the fact and are never used to make or score a
        call: the paper book holds every call to its result.
      </p>
    </>
  );
}
