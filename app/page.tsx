import { deskLabel } from "@/lib/desks";
import Link from "next/link";
import { statusOf } from "@/lib/callStatus";
import { q } from "@/lib/db";
import { CALL_FORECAST_SOURCES, currentForecasts, loggedOnlySummary, weatherForecastCount } from "@/lib/forecasts";
import { recentNewsChecks } from "@/desks/news/desk";
import { healthView } from "@/lib/health";
import { buildLedger } from "@/lib/ledger";
import { pct, usd } from "@/lib/num";
import { etDay, fmtET } from "@/lib/time";
import { DownBanner, HealthTable } from "@/components/HealthPanel";
import { periodLabel } from "@/desks/data/desk";
import { VENUE_LABEL, type Venue } from "@/venues/types";

export const dynamic = "force-dynamic";

const FORECAST_NAMES: Record<string, string> = {
  "us.cpi.mom": "CPI, change over the month",
  "us.cpi.yoy": "CPI, change over twelve months",
  "us.corecpi.mom": "Core CPI, change over the month",
  "us.corecpi.yoy": "Core CPI, change over twelve months",
  "us.pce.mom": "PCE prices, change over the month",
  "us.pce.yoy": "PCE prices, change over twelve months",
  "us.corepce.mom": "Core PCE prices, change over the month",
  "us.corepce.yoy": "Core PCE prices, change over twelve months",
  "us.unrate": "Unemployment rate",
  "us.gdp.saar": "Real GDP growth, annual rate",
};
const EFFECT_LABEL: Record<string, string> = {
  settles_yes: "Settles it YES",
  settles_no: "Settles it NO",
  strong_yes: "Points strongly to YES",
  strong_no: "Points strongly to NO",
  lean_yes: "Leans YES",
  lean_no: "Leans NO",
  none: "No change",
};
const SOURCE_NAMES: Record<string, string> = {
  "clevelandfed.nowcast": "Cleveland Fed nowcast",
  "chicagofed.cflmi": "Chicago Fed labor indicators",
  "atlantafed.gdpnow": "Atlanta Fed GDPNow",
  "nyfed.nowcast": "New York Fed Staff Nowcast",
};
/** Plain names for the sources that are logged only. */
const LOGGED_NAMES: Record<string, string> = {
  "odds.consensus": "Sportsbook odds (paper study only)",
  "youtube.stats": "YouTube views and subscribers",
  "crowd.metaculus": "Metaculus, matched to watched markets",
  "crowd.predictit": "PredictIt, matched to watched markets",
  "crowd.manifold": "Manifold, matched to watched markets",
  "crowd.polyintl": "International Polymarket, matched to watched markets",
  "deribit.implied": "Deribit options-implied odds",
  "wikipedia.pageviews": "Wikipedia pageviews",
  "openmeteo.ensemble": "Open-Meteo ensemble temperatures",
  "apple.charts": "App Store charts",
  "google.trends": "Google trending searches",
  "congress.bills": "Congress.gov bill actions",
  "courtlistener.scotus": "Supreme Court opinions (CourtListener)",
  "bluesky.search": "Bluesky posts",
  "stocktwits.stream": "Stocktwits sentiment",
  "atlantafed.mpt": "Atlanta Fed rate probabilities",
  "atlantafed.gdpnow.history": "GDPNow past accuracy",
};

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
  const [rows, c, ledger, forecasts, sentiment, weatherCount, loggedOnly, news] = await Promise.all([
    healthView(), counts(), buildLedger(), currentForecasts(60, { sources: CALL_FORECAST_SOURCES }), currentForecasts(10, { sources: ["stocktwits.stream"] }),
    weatherForecastCount(), loggedOnlySummary(), recentNewsChecks(12),
  ]);
  // Station weather forecasts run to hundreds of rows; they are counted here and listed in the forecasts download.
  const today = etDay();
  const todays = ledger.calls.filter((x) => etDay(x.madeAt) === today).reverse();
  const firstCalls = todays.filter((x) => x.repeatOf === null);
  const byDesk = new Map<string, number>();
  for (const x of firstCalls) byDesk.set(x.desk, (byDesk.get(x.desk) ?? 0) + 1);
  const SHOWN = 25;
  const open = ledger.positions.filter((p) => p.status === "open").sort((a, b) => b.openedAt.getTime() - a.openedAt.getTime());
  return (
    <>
      <h1>Today, {today}</h1>
      <DownBanner rows={rows} />

      <h2>Today&apos;s calls</h2>
      {todays.length === 0 ? (
        <div className="note muted">
          No calls today. The cross-venue spread desk writes a call when a confirmed pair shows a spread after both venues&apos;
          fees (see <Link href="/spreads">Spreads</Link>). The data and forecasts desk writes one when a public forecast puts a
          market&apos;s chance well away from its price. The baselines draw their daily sample after 10 AM ET.
        </div>
      ) : (
        <>
          <p className="small muted">
            {firstCalls.length} new call{firstCalls.length === 1 ? "" : "s"} and {todays.length - firstCalls.length} repeat
            {todays.length - firstCalls.length === 1 ? "" : "s"} today. Repeats are counted but scored once. By desk:{" "}
            {[...byDesk.entries()].map(([d, n]) => `${deskLabel(d)} ${n}`).join("; ")}.
            {firstCalls.length > SHOWN && (
              <>
                {" "}
                The latest {SHOWN} are shown; <Link href="/calls">all calls</Link>.
              </>
            )}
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
                {firstCalls.slice(0, SHOWN).map((x) => {
                  const st = statusOf(x);
                  return (
                    <tr key={x.id}>
                      <td className="small">
                        <Link href={`/calls/${x.id}`}>{fmtET(x.madeAt)}</Link>
                      </td>
                      <td>{deskLabel(x.desk)}</td>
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
                  <td>{deskLabel(p.desk)}</td>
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

      <h2>Public forecasts being followed</h2>
      {forecasts.length === 0 ? (
        <div className="note muted">None read yet. They are read within the hour and logged the moment they are first seen.</div>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>What</th>
                <th>For</th>
                <th className="num">Forecast</th>
                <th>Source</th>
                <th>First seen with this value</th>
              </tr>
            </thead>
            <tbody>
              {forecasts.map((f) => {
                const [indicator = "", period = ""] = f.subject.split(":");
                return (
                  <tr key={f.id}>
                    <td>{FORECAST_NAMES[indicator] ?? indicator}</td>
                    <td>{periodLabel(period)}</td>
                    <td className="num">{f.value === null ? "none" : `${(Math.abs(f.value) < 0.005 ? 0 : f.value).toFixed(2)}%`}</td>
                    <td className="small">
                      {f.url ? (
                        <a href={f.url} rel="noreferrer" target="_blank">
                          {SOURCE_NAMES[f.source] ?? f.source}
                        </a>
                      ) : (
                        (SOURCE_NAMES[f.source] ?? f.source)
                      )}
                    </td>
                    <td className="small">{fmtET(f.firstSeenAt)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <p className="muted small">
        These are other people&apos;s public estimates, not results. A call may only use a forecast that had already
        been logged here when the call was made.
        {weatherCount > 0 && <> Also followed: {weatherCount} station temperature forecasts from the National Weather Service.</>}{" "}
        Everything logged is in the <a href="/api/export/forecasts">forecasts download</a> (CSV).
      </p>
      {loggedOnly.length > 0 && (
        <>
          <h3>Also logged, last two days (no calls come from these yet)</h3>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Source</th>
                  <th>What each reading is</th>
                  <th className="num">Items</th>
                  <th>Last new reading</th>
                </tr>
              </thead>
              <tbody>
                {loggedOnly.map((l) => (
                  <tr key={l.source}>
                    <td>{LOGGED_NAMES[l.source] ?? l.source}</td>
                    <td className="small">{l.unit}</td>
                    <td className="num">{l.items.toLocaleString("en-US")}</td>
                    <td className="small">{fmtET(l.lastNewAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
      {sentiment.length > 0 && (
        <p className="muted small">
          Online sentiment, logged only (no calls come from it yet):{" "}
          {sentiment
            .map((f) => `${f.subject.split(":")[1]?.replace(".X", "")} ${f.value === null ? "no tagged messages" : `${pct(f.value)} bullish`}`)
            .join("; ")}{" "}
          among the tagged messages in Stocktwits&apos; latest 30 for each. This crowd leans one way most of the time, so a
          reading only means something against its own usual level, which is being measured.
        </p>
      )}

      <h2>News the desk has read</h2>
      {news.length === 0 ? (
        <div className="note muted">
          Nothing yet. Headlines from public news feeds are logged as they appear; a fresh one that bears directly on a
          watched market gets a careful reading, and that reading is listed here whether or not a call follows.
        </div>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Headline first seen</th>
                <th>Headline</th>
                <th>Market</th>
                <th className="num">Price then</th>
                <th>Reading</th>
                <th className="num">Ours</th>
                <th className="num">Gap</th>
                <th>What followed</th>
              </tr>
            </thead>
            <tbody>
              {news.map((n) => (
                <tr key={n.id}>
                  <td className="small">{fmtET(n.firstSeenAt)}</td>
                  <td className="small">
                    {n.url ? (
                      <a href={n.url} rel="noreferrer" target="_blank">
                        {n.headline}
                      </a>
                    ) : (
                      n.headline
                    )}
                    <div className="muted">{n.feed}</div>
                  </td>
                  <td className="small">
                    <Link href={`/markets/${n.venue}/${encodeURIComponent(n.marketId)}`}>{n.marketTitle}</Link>
                  </td>
                  <td className="num">{n.priceThen === null ? "none" : pct(n.priceThen, 1)}</td>
                  <td className="small">
                    {n.effect ? EFFECT_LABEL[n.effect] ?? n.effect : "not read"}
                    <div className="muted">{n.reason}</div>
                  </td>
                  <td className="num">{n.ourProbYes === null ? "none" : pct(n.ourProbYes, 1)}</td>
                  <td className="num">{n.gap === null ? "none" : `${n.gap > 0 ? "+" : ""}${(n.gap * 100).toFixed(1)} pts`}</td>
                  <td className="small">{n.callId ? <Link href={`/calls/${n.callId}`}>call {n.callId}</Link> : n.outcome}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="muted small">
        &quot;Price then&quot; is the market&apos;s price just before the headline came out. &quot;Ours&quot; is that price
        moved by a fixed step in the direction the news points; the desk does not guess a number from a headline. The
        gap is the difference. Markets often hear news before a feed publishes it. Every reading is in the{" "}
        <a href="/api/export/news">news download</a> (CSV).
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
