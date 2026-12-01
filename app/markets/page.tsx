import Link from "next/link";
import { q } from "@/lib/db";
import { CATEGORIES } from "@/lib/categories";
import { pct } from "@/lib/num";
import { ago, fmtET } from "@/lib/time";
import { VENUE_LABEL, type Venue } from "@/venues/types";

export const dynamic = "force-dynamic";

interface Row {
  venue: Venue;
  market_id: string;
  title: string;
  category: string;
  tradable_in_mi: boolean;
  is_sports: boolean;
  watched: boolean;
  status: string | null;
  close_time: Date | null;
  yes_bid: string | null;
  yes_ask: string | null;
  read_at: Date | null;
}

type SP = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";

export default async function Markets({ searchParams }: { searchParams: Promise<SP> }) {
  const sp = await searchParams;
  const text = one(sp.q).trim();
  const venue = one(sp.venue);
  const category = one(sp.category);
  const mi = one(sp.mi) || "yes"; // main board: Michigan-tradable only
  const watched = one(sp.watched);
  const showClosed = one(sp.closed) === "1";

  const where: string[] = [];
  const params: unknown[] = [];
  const add = (sql: string, v: unknown) => {
    params.push(v);
    where.push(sql.replace("$?", `$${params.length}`));
  };
  if (text) {
    params.push(`%${text}%`);
    where.push(`(m.title ILIKE $${params.length} OR m.market_id ILIKE $${params.length})`);
  }
  if (venue === "kalshi" || venue === "polyus") add("m.venue = $?", venue);
  if (category) add("m.category = $?", category);
  if (mi === "yes") where.push("m.tradable_in_mi");
  if (mi === "no") where.push("NOT m.tradable_in_mi");
  if (watched === "1") where.push("m.watched");
  if (!showClosed) where.push("NOT m.resolved AND (m.close_time IS NULL OR m.close_time > now())");

  const rows = await q<Row>(
    `SELECT m.venue, m.market_id, m.title, m.category, m.tradable_in_mi, m.is_sports, m.watched, m.status,
       m.close_time, s.yes_bid, s.yes_ask, s.read_at
     FROM markets m
     LEFT JOIN LATERAL (
       SELECT yes_bid, yes_ask, read_at FROM price_snapshots p
       WHERE p.venue = m.venue AND p.market_id = m.market_id ORDER BY read_at DESC LIMIT 1
     ) s ON true
     ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
     ORDER BY m.watched DESC, m.last_volume_24h DESC NULLS LAST, m.close_time ASC NULLS LAST
     LIMIT 200`,
    params,
  );

  const qs = new URLSearchParams(
    Object.entries({ q: text, venue, category, mi, watched, closed: showClosed ? "1" : "" }).filter(([, v]) => v),
  ).toString();

  return (
    <>
      <h1>Markets</h1>
      <p className="lead">
        Both venues&apos; catalogues. The main board shows markets tradable in Michigan; sports are kept as a paper study
        only.
      </p>
      <form className="filters" method="get">
        <label>
          Search
          <input name="q" defaultValue={text} placeholder="title or id" />
        </label>
        <label>
          Venue
          <select name="venue" defaultValue={venue}>
            <option value="">Both</option>
            <option value="kalshi">Kalshi</option>
            <option value="polyus">Polymarket US</option>
          </select>
        </label>
        <label>
          Category
          <select name="category" defaultValue={category}>
            <option value="">All</option>
            {CATEGORIES.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </label>
        <label>
          Tradable in MI
          <select name="mi" defaultValue={mi}>
            <option value="yes">Yes (main board)</option>
            <option value="no">No (study only)</option>
            <option value="all">All</option>
          </select>
        </label>
        <label>
          Watched
          <select name="watched" defaultValue={watched}>
            <option value="">All</option>
            <option value="1">Watched only</option>
          </select>
        </label>
        <label>
          Closed
          <select name="closed" defaultValue={showClosed ? "1" : ""}>
            <option value="">Hide</option>
            <option value="1">Show</option>
          </select>
        </label>
        <button type="submit">Filter</button>
        <a className="small" href={`/api/export/markets?${qs}`}>
          Download CSV
        </a>
      </form>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Market</th>
              <th>Venue</th>
              <th>Category</th>
              <th>MI</th>
              <th className="num">Yes bid</th>
              <th className="num">Yes ask</th>
              <th>Price read</th>
              <th>Closes</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && (
              <tr>
                <td colSpan={8} className="muted">
                  No markets match. If the catalogue has not run yet, see Source health on Home.
                </td>
              </tr>
            )}
            {rows.map((r) => (
              <tr key={`${r.venue}|${r.market_id}`}>
                <td>
                  <Link href={`/markets/${r.venue}/${encodeURIComponent(r.market_id)}`}>{r.title}</Link>
                  {r.watched && <span className="chip" style={{ marginLeft: 6 }}>watched</span>}
                </td>
                <td>{VENUE_LABEL[r.venue]}</td>
                <td>{r.category}</td>
                <td>{r.tradable_in_mi ? "yes" : <span className="chip warn">no</span>}</td>
                <td className="num">{r.yes_bid === null ? "none" : pct(Number(r.yes_bid))}</td>
                <td className="num">{r.yes_ask === null ? "none" : pct(Number(r.yes_ask))}</td>
                <td className="small">{r.read_at ? ago(r.read_at) : "not yet"}</td>
                <td className="small">{fmtET(r.close_time)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="muted small">Showing up to 200. Narrow with search or filters.</p>
    </>
  );
}
