import { deskLabel } from "@/lib/desks";
import Link from "next/link";
import { statusOf } from "@/lib/callStatus";
import { buildLedger } from "@/lib/ledger";
import { pct } from "@/lib/num";
import { fmtET } from "@/lib/time";
import { VENUE_LABEL } from "@/venues/types";

export const dynamic = "force-dynamic";

type SP = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";

export default async function CallsPage({ searchParams }: { searchParams: Promise<SP> }) {
  const sp = await searchParams;
  const desk = one(sp.desk);
  const show = one(sp.show) || "all";
  const ledger = await buildLedger();
  const desks = [...new Set(ledger.calls.map((c) => c.desk))].sort();
  let rows = [...ledger.calls].reverse();
  if (desk) rows = rows.filter((c) => c.desk === desk);
  if (show === "first") rows = rows.filter((c) => c.repeatOf === null);
  if (show === "scored") rows = rows.filter((c) => c.score.scored);
  if (show === "waiting") rows = rows.filter((c) => c.score.reason === "not resolved yet");
  if (show === "unscored") rows = rows.filter((c) => !c.score.scored && c.score.reason !== "not resolved yet");
  const total = rows.length;
  rows = rows.slice(0, 300);

  return (
    <>
      <h1>Calls</h1>
      <p className="lead">
        Every call as it was logged. A call is never edited or deleted; corrections are added as separate notes. Until the
        rules are frozen, every call is a trial.
      </p>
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
            <option value="scored">Scored</option>
            <option value="waiting">Waiting for a result</option>
            <option value="unscored">Not scored, with the reason</option>
          </select>
        </label>
        <button type="submit">Filter</button>
        <a className="small" href="/api/export/calls">
          Download all calls (CSV)
        </a>
      </form>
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
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && (
              <tr>
                <td colSpan={8} className="muted">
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
                  <td>
                    <span className={`chip ${st.tone}`}>{st.text}</span>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="muted small">
        Showing {rows.length.toLocaleString()} of {total.toLocaleString()}. &quot;Ours&quot; and &quot;Market&quot; are the
        probability of YES: ours, and the market&apos;s mid price at the moment of the call.
      </p>
    </>
  );
}
