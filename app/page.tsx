import { q } from "@/lib/db";
import { healthView } from "@/lib/health";
import { etDay } from "@/lib/time";
import { DownBanner, HealthTable } from "@/components/HealthPanel";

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
  const [rows, c] = await Promise.all([healthView(), counts()]);
  return (
    <>
      <h1>Today, {etDay()}</h1>
      <DownBanner rows={rows} />

      <h2>Today&apos;s calls</h2>
      <div className="note muted">No calls yet. The desks that write calls are built in step 2 (cross-venue gaps) and step 3.</div>

      <h2>Open paper positions</h2>
      <div className="note muted">None yet. The paper book starts with the first calls.</div>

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
