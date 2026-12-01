import { notFound } from "next/navigation";
import { q } from "@/lib/db";
import { pct } from "@/lib/num";
import { fmtET } from "@/lib/time";
import { PriceChart } from "@/components/PriceChart";
import { VENUE_LABEL, type FeeSchedule, type Venue } from "@/venues/types";

export const dynamic = "force-dynamic";

interface Version {
  id: string;
  title: string;
  subtitle: string | null;
  rules_primary: string | null;
  rules_secondary: string | null;
  settlement_sources: { name: string; url: string | null }[] | null;
  contract_terms_url: string | null;
  category: string;
  venue_category: string | null;
  is_sports: boolean;
  tradable_in_mi: boolean;
  mi_policy: string;
  open_time: Date | null;
  close_time: Date | null;
  expected_resolve_time: Date | null;
  latest_resolve_time: Date | null;
  status: string | null;
  fee_schedule: FeeSchedule;
  event_id: string | null;
  series_id: string | null;
  first_seen_at: Date;
}

interface Snap {
  read_at: Date;
  source: string;
  yes_bid: string | null;
  yes_ask: string | null;
  no_bid: string | null;
  no_ask: string | null;
  last_price: string | null;
  yes_bids: [number, number][] | null;
  yes_asks: [number, number][] | null;
  volume_24h: string | null;
}

function feeText(f: FeeSchedule): string {
  if (f.model === "pending") return "Not read yet (waiting on the venue's series details).";
  if (f.model === "quadratic") {
    const parts = ["coefficient x contracts x price x (1 - price)"];
    if (f.coefficient !== null) parts.push(`coefficient ${f.coefficient}`);
    if (f.multiplier !== null) parts.push(`series multiplier ${f.multiplier}`);
    if (f.venueFeeType) parts.push(`venue fee type "${f.venueFeeType}"`);
    return parts.join("; ");
  }
  return `${f.model}${f.venueFeeType ? ` (${f.venueFeeType})` : ""}`;
}

export default async function MarketPage({ params }: { params: Promise<{ venue: string; id: string }> }) {
  const { venue, id } = await params;
  if (venue !== "kalshi" && venue !== "polyus") notFound();
  const marketId = decodeURIComponent(id);
  const versions = await q<Version>(
    "SELECT * FROM market_versions WHERE venue = $1 AND market_id = $2 ORDER BY id DESC",
    [venue, marketId],
  );
  const v = versions[0];
  if (!v) notFound();
  const [idx] = await q<{ watched: boolean; watch_reason: string | null; resolved: boolean }>(
    "SELECT watched, watch_reason, resolved FROM markets WHERE venue = $1 AND market_id = $2",
    [venue, marketId],
  );
  const snaps = await q<Snap>(
    `SELECT read_at, source, yes_bid, yes_ask, no_bid, no_ask, last_price, yes_bids, yes_asks, volume_24h
     FROM price_snapshots WHERE venue = $1 AND market_id = $2 AND read_at > now() - interval '30 days'
     ORDER BY read_at ASC`,
    [venue, marketId],
  );
  const results = await q<{ outcome: string; settlement_value: string | null; resolved_at: Date | null; source: string; seen_at: Date }>(
    "SELECT outcome, settlement_value, resolved_at, source, seen_at FROM resolutions WHERE venue = $1 AND market_id = $2 ORDER BY seen_at",
    [venue, marketId],
  );
  const latest = snaps[snaps.length - 1];
  const lastBook = [...snaps].reverse().find((s) => s.source === "book");
  const n = (s: string | null) => (s === null ? null : Number(s));

  return (
    <>
      <h1>{v.title}</h1>
      <p className="lead">
        {VENUE_LABEL[venue as Venue]} · <span className="mono">{marketId}</span> · {v.category}
        {v.venue_category ? ` (venue: ${v.venue_category})` : ""} · Tradable in MI:{" "}
        <strong>{v.tradable_in_mi ? "yes" : "no"}</strong>
        {v.is_sports ? " · sports (paper study only)" : ""}
        {idx?.watched ? ` · watched (${idx.watch_reason ?? "manual"})` : ""}
      </p>
      <p className="small muted">
        <a href={`/api/export/snapshots?venue=${venue}&market=${encodeURIComponent(marketId)}`}>
          Download this market&apos;s snapshots (CSV)
        </a>
      </p>

      <div className="grid">
        <div className="card">
          <div className="muted small">Latest yes bid / ask</div>
          <div className="stat">
            {latest ? `${latest.yes_bid ? pct(n(latest.yes_bid)) : "none"} / ${latest.yes_ask ? pct(n(latest.yes_ask)) : "none"}` : "no read yet"}
          </div>
          <div className="muted small">{latest ? `read ${fmtET(latest.read_at)}` : ""}</div>
        </div>
        <div className="card">
          <div className="muted small">Closes</div>
          <div>{fmtET(v.close_time)}</div>
          <div className="muted small">Expected result: {fmtET(v.expected_resolve_time)}</div>
          {v.latest_resolve_time && <div className="muted small">Latest possible result: {fmtET(v.latest_resolve_time)}</div>}
        </div>
        <div className="card">
          <div className="muted small">Status</div>
          <div>{v.status ?? "not known"}</div>
          <div className="muted small">Fees: {feeText(v.fee_schedule)}</div>
        </div>
      </div>

      <h2>Price history (last 30 days)</h2>
      <PriceChart points={snaps.map((s) => ({ t: new Date(s.read_at), bid: n(s.yes_bid), ask: n(s.yes_ask) }))} />

      {lastBook && (
        <>
          <h2>Order book, top levels ({fmtET(lastBook.read_at)})</h2>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th className="num">Yes bid</th>
                  <th className="num">Contracts</th>
                  <th className="num">Yes ask</th>
                  <th className="num">Contracts</th>
                </tr>
              </thead>
              <tbody>
                {Array.from({ length: Math.max(lastBook.yes_bids?.length ?? 0, lastBook.yes_asks?.length ?? 0) }).map((_, i) => (
                  <tr key={i}>
                    <td className="num">{lastBook.yes_bids?.[i] ? pct(lastBook.yes_bids[i]![0], 1) : ""}</td>
                    <td className="num">{lastBook.yes_bids?.[i]?.[1]?.toLocaleString() ?? ""}</td>
                    <td className="num">{lastBook.yes_asks?.[i] ? pct(lastBook.yes_asks[i]![0], 1) : ""}</td>
                    <td className="num">{lastBook.yes_asks?.[i]?.[1]?.toLocaleString() ?? ""}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      <h2>Resolution rules (verbatim from the venue)</h2>
      <div className="note">
        <pre className="rules">{v.rules_primary ?? "The venue gave no rules text."}</pre>
        {v.rules_secondary && (
          <>
            <hr style={{ border: 0, borderTop: "1px solid var(--border)" }} />
            <pre className="rules">{v.rules_secondary}</pre>
          </>
        )}
      </div>
      <p className="small">
        Settlement source:{" "}
        {v.settlement_sources?.length
          ? v.settlement_sources.map((s, i) => (
              <span key={i}>
                {i > 0 && ", "}
                {s.url ? <a href={s.url}>{s.name}</a> : s.name}
              </span>
            ))
          : "named in the rules above"}
        {v.contract_terms_url && (
          <>
            {" "}
            · <a href={v.contract_terms_url}>Contract terms</a>
          </>
        )}
      </p>

      <h2>Results published by the venue</h2>
      {results.length === 0 ? (
        <div className="note muted">None yet.</div>
      ) : (
        <ul>
          {results.map((r, i) => (
            <li key={i}>
              {r.outcome}
              {r.settlement_value !== null ? ` (pays ${r.settlement_value} per contract)` : ""} · result time{" "}
              {fmtET(r.resolved_at)} · first seen {fmtET(r.seen_at)} · {r.source}
            </li>
          ))}
        </ul>
      )}

      <h2>Catalogue history</h2>
      <p className="muted small">A new version is logged only when a catalogue field changes. Nothing is edited in place.</p>
      <ul className="small">
        {versions.map((x) => (
          <li key={x.id}>
            {fmtET(x.first_seen_at)}: status {x.status ?? "not known"}, closes {fmtET(x.close_time)}, MI rule{" "}
            <span className="mono">{x.mi_policy}</span>
          </li>
        ))}
      </ul>
    </>
  );
}
