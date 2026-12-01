import Link from "next/link";
import { statusOf } from "@/lib/callStatus";
import { q } from "@/lib/db";
import { healthView } from "@/lib/health";
import { buildLedger } from "@/lib/ledger";
import { pct, usd } from "@/lib/num";
import { etDay, fmtET } from "@/lib/time";
import { DownBanner, HealthTable } from "@/components/HealthPanel";
import { VENUE_LABEL, type Venue } from "@/venues/types";

export const dynamic = "force-dynamic";

async function counts() {
  const [m] = await q<{ total: string; mi: string; watched: string; sports: string }>(
    `SELECT count(*)::text AS total,
       count(*) FILTER (WHERE tradable_in_mi AND NOT resolved)::text AS mi,
       count(*) FILTER (WHERE watched)::text AS watched,
       count(*) FILTER (WHERE is_sports)::text AS sports
     FROM markets`,
  );
  const [s] = await q<{ n: string }>(
    `SELECT count(*)::text AS n FROM price_snapshots
     WHERE read_at >= (date_trunc('day', now() AT TIME ZONE 'America/New_York') AT TIME ZONE 'America/New_York')`,
  );
  return { ...m, snapsToday: s?.n ?? "0" };
}

export default async function Home() {
  const [rows, c, ledger] = await Promise.all([healthView(), counts(), buildLedger()]);
  const today = etDay();
  const todays = ledger.calls.filter((x) => etDay(x.madeAt) === today).reverse();
  const firstCalls = todays.filter((x) => x.repeatOf === null);
  const open = ledger.positions.filter((p) => p.status === "open").sort((a, b) => b.openedAt.getTime() - a.openedAt.getTime());
  return (
    <>
      <h1>Today, {today}</h1>
      <DownBanner rows={rows} />

      <h2>Today&apos;s calls</h2>
      {todays.length === 0 ? (
        <div className="note muted">
          No calls today. The cross-venue gap desk writes a call when a confirmed pair shows a gap after both venues&apos;
          fees. See <Link href="/gaps">Gaps</Link> for what it is watching.
        </div>
      ) : (
        <>
          <p className="small muted">
            {firstCalls.length} new call{firstCalls.length === 1 ? "" : "s"} and {todays.length - firstCalls.length} repeat
            {todays.length - firstCalls.length === 1 ? "" : "s"} today. Repeats are counted but scored once.
          </p>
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
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {firstCalls.slice(0, 40).map((x) => {
                  const st = statusOf(x);
                  return (
                    <tr key={x.id}>
                      <td className="small">
                        <Link href={`/calls/${x.id}`}>{fmtET(x.madeAt)}</Link>
                      </td>
                      <td>{x.desk}</td>
                      <td>
                        {x.title}
                        <div className="muted small">{VENUE_LABEL[x.venue]}</div>
                      </td>
                      <td>{x.side.toUpperCase()}</td>
                      <td className="num">{pct(x.ourProbYes, 1)}</td>
                      <td className="num">{x.yesMid === null ? "none" : pct(x.yesMid, 1)}</td>
                      <td>
                        <span className={`chip ${st.tone}`}>{st.text}</span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      )}

      <h2>Open paper positions</h2>
      {open.length === 0 ? (
        <div className="note muted">None. The paper book opens a position when a desk makes a call it can fill.</div>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Opened</th>
                <th>Desk</th>
                <th>Position</th>
                <th className="num">Staked, fees included</th>
              </tr>
            </thead>
            <tbody>
              {open.slice(0, 40).map((p) => (
                <tr key={p.key}>
                  <td className="small">{fmtET(p.openedAt)}</td>
                  <td>{p.desk}</td>
                  <td className="small">
                    {p.legs.map((leg) => (
                      <div key={leg.callId}>
                        <Link href={`/calls/${leg.callId}`}>
                          {leg.side.toUpperCase()} {leg.contracts.toLocaleString()} at{" "}
                          {leg.avgPrice === null ? "none" : pct(leg.avgPrice, 1)}
                        </Link>{" "}
                        · {VENUE_LABEL[leg.venue as Venue] ?? leg.venue} · {leg.title}
                      </div>
                    ))}
                  </td>
                  <td className="num">{usd(p.cost + p.fees)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="muted small">
        Paper only. Closed positions and scores are on the <Link href="/scoreboard">Scoreboard</Link>.
      </p>

      <h2>Data being logged</h2>
      <div className="grid">
        <div className="card">
          <div className="stat">{Number(c?.total ?? 0).toLocaleString()}</div>
          <div className="muted small">markets in the catalogue (both venues)</div>
        </div>
        <div className="card">
          <div className="stat">{Number(c?.mi ?? 0).toLocaleString()}</div>
          <div className="muted small">open markets tradable in Michigan</div>
        </div>
        <div className="card">
          <div className="stat">{Number(c?.watched ?? 0).toLocaleString()}</div>
          <div className="muted small">watched (order book read every few minutes)</div>
        </div>
        <div className="card">
          <div className="stat">{Number(c?.snapsToday ?? 0).toLocaleString()}</div>
          <div className="muted small">price snapshots logged today</div>
        </div>
      </div>

      <h2>Source health</h2>
      <HealthTable rows={rows} />
    </>
  );
}
