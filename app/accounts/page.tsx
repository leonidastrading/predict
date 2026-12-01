import { q } from "@/lib/db";
import { pct, usd } from "@/lib/num";
import { fmtET } from "@/lib/time";
import { readKalshiAccount, readPolyusAccount, type AccountView } from "@/venues/accounts";

export const dynamic = "force-dynamic";

const NAMES: Record<AccountView["venue"], string> = { kalshi: "Kalshi", polyus: "Polymarket US" };

async function titlesFor(views: AccountView[]): Promise<Map<string, string>> {
  const ids = views.flatMap((v) => [...v.positions.map((p) => p.market), ...v.fills.map((f) => f.market)]).filter(Boolean);
  if (ids.length === 0) return new Map();
  try {
    const rows = await q<{ venue: string; market_id: string; title: string }>(
      "SELECT venue, market_id, title FROM markets WHERE market_id = ANY($1)",
      [[...new Set(ids)]],
    );
    return new Map(rows.map((r) => [`${r.venue}|${r.market_id}`, r.title]));
  } catch {
    return new Map(); // titles are a convenience; the ids are shown either way
  }
}

function Venue({ v, titles }: { v: AccountView; titles: Map<string, string> }) {
  const name = NAMES[v.venue];
  const title = (id: string, own: string | null) => own ?? titles.get(`${v.venue}|${id}`) ?? null;
  if (v.missing.length) {
    return (
      <div className="note muted">
        Not connected. To show your {name} account, set{" "}
        {v.missing.map((m, i) => (
          <span key={m}>
            {i > 0 ? " and " : ""}
            <code>{m}</code>
          </span>
        ))}{" "}
        in Vercel (Project, Settings, Environment Variables), then redeploy.
      </div>
    );
  }
  if (v.error) {
    return (
      <div className="note">
        Could not read your {name} account just now: {v.error}. Nothing was changed on the venue. This is also written to
        the logs.
      </div>
    );
  }
  return (
    <>
      <div className="grid">
        <div className="card">
          <div className="stat">{usd(v.cash)}</div>
          <div className="muted small">cash available</div>
        </div>
        {v.figures.map((f) => (
          <div className="card" key={f.label}>
            <div className="stat">{usd(f.value)}</div>
            <div className="muted small">{f.label}</div>
          </div>
        ))}
      </div>
      <h3>Positions</h3>
      {v.positions.length === 0 ? (
        <div className="note muted">No open positions.</div>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Market</th>
                <th>Side</th>
                <th className="num">Contracts</th>
                <th className="num">Cost of what is held</th>
                <th className="num">Realized profit or loss</th>
                <th className="num">{v.venue === "kalshi" ? "Fees paid" : "Value, as the venue reports it"}</th>
              </tr>
            </thead>
            <tbody>
              {v.positions.map((p) => (
                <tr key={p.market + p.side}>
                  <td>
                    {title(p.market, p.title) ?? p.market}
                    <div className="muted small mono">
                      {p.market}
                      {p.note ? ` · ${p.note}` : ""}
                    </div>
                  </td>
                  <td>{p.side}</td>
                  <td className="num">{p.contracts.toLocaleString("en-US")}</td>
                  <td className="num">{usd(p.costBasis)}</td>
                  <td className="num">{usd(p.realizedPnl)}</td>
                  <td className="num">{usd(v.venue === "kalshi" ? p.fees : p.venueValue)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <h3>Latest fills</h3>
      {v.fills.length === 0 ? (
        <div className="note muted">No fills.</div>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Time (ET)</th>
                <th>Market</th>
                <th>Side</th>
                <th className="num">Contracts</th>
                <th className="num">Price</th>
                <th className="num">Fee</th>
                <th>Taker</th>
              </tr>
            </thead>
            <tbody>
              {v.fills.map((f) => (
                <tr key={f.id || `${f.market}${f.at?.getTime()}`}>
                  <td className="small">{fmtET(f.at)}</td>
                  <td>
                    {title(f.market, null) ?? f.market}
                    {f.note && <div className="muted small">{f.note}</div>}
                  </td>
                  <td>{[f.action, f.side].filter(Boolean).join(" ")}</td>
                  <td className="num">{f.contracts.toLocaleString("en-US")}</td>
                  <td className="num">{f.price === null ? "not given" : pct(f.price, 1)}</td>
                  <td className="num">{f.fee === null ? "not given" : usd(f.fee)}</td>
                  <td>{f.taker === null ? "not given" : f.taker ? "yes" : "no"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="muted small">
        Read {fmtET(v.readAt)}. {v.notes.join(" ")}
      </p>
    </>
  );
}

export default async function Page() {
  const views = await Promise.all([readKalshiAccount(), readPolyusAccount()]);
  const titles = await titlesFor(views);
  return (
    <>
      <h1>Accounts</h1>
      <p className="lead">
        Your real Kalshi and Polymarket US accounts, read live from each venue each time this page opens. These are kept
        apart from the paper results: nothing here is stored, scored or added to the ledger.
      </p>
      <div className="note small">
        This tool only ever reads. Every request it sends is a GET; there is no code that could place, change or cancel
        an order. Your keys stay in Vercel&apos;s environment variables and are never shown or logged. If a venue lets you
        make a read-only key, use one.
      </div>
      {views.map((v) => (
        <section key={v.venue}>
          <h2>{NAMES[v.venue]}</h2>
          <Venue v={v} titles={titles} />
        </section>
      ))}
    </>
  );
}
