import type { HealthView } from "@/lib/health";
import { ago, fmtET } from "@/lib/time";

export function DownBanner({ rows }: { rows: HealthView[] }) {
  const down = rows.filter((r) => r.down);
  if (down.length === 0) return null;
  return (
    <div className="alert" role="alert">
      <strong>Not working right now:</strong>{" "}
      {down
        .map((r) =>
          r.status === "failing"
            ? `${r.label}: ${(r.last_error ?? "failing").slice(0, 140)} (since ${fmtET(r.last_error_at)})`
            : r.last_run_at
              ? `${r.label} (no report ${ago(r.last_run_at)})`
              : `${r.label} (has not run yet)`,
        )
        .join("; ")}
      .
    </div>
  );
}

const DETAIL_LABELS: Record<string, string> = {
  pages: "pages",
  markets: "markets",
  sportsSkippedBySetting: "sports skipped (setting)",
  passDone: "hourly pass finished",
  read: "read",
  changedAndWritten: "changed and logged",
  watched: "watched",
  checked: "checked",
  due: "due",
  errors: "errors",
  waitingFirstPass: "waiting for first pass",
  waitingCarefulCheck: "waiting for careful check",
  matchesThisRun: "matches this run",
  spentTodayUsd: "AI spend today ($)",
  dailyCapUsd: "daily cap ($)",
  repeatedlyFailing: "checks failing repeatedly",
  waiting: "waiting",
  confirmedPairs: "confirmed pairs",
  scanned: "scanned",
  withGapAfterFees: "with a spread after fees",
  callsWritten: "calls written",
  repeats: "repeats",
};

function detailText(d: Record<string, unknown> | null): string {
  if (!d) return "";
  return Object.entries(d)
    .filter(([k, v]) => k in DETAIL_LABELS && v !== undefined && v !== null)
    .map(([k, v]) => `${DETAIL_LABELS[k]}: ${typeof v === "boolean" ? (v ? "yes" : "no") : typeof v === "number" ? v.toLocaleString() : String(v)}`)
    .join(" · ");
}

export function HealthTable({ rows }: { rows: HealthView[] }) {
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Source</th>
            <th>Status</th>
            <th>Last run</th>
            <th>Last good run</th>
            <th>Last error</th>
            <th>Details</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.source}>
              <td>
                {r.label}
                <div className="muted small mono">{r.source}</div>
              </td>
              <td>
                {r.status === "failing" ? (
                  <span className="chip bad">failing</span>
                ) : r.stale ? (
                  <span className="chip warn">{r.last_run_at ? "late" : "not run yet"}</span>
                ) : r.status === "ok" ? (
                  <span className="chip ok">ok</span>
                ) : (
                  <span className="chip">unknown</span>
                )}
              </td>
              <td className="small">{r.last_run_at ? ago(r.last_run_at) : "never"}</td>
              <td className="small">{r.last_ok_at ? fmtET(r.last_ok_at) : "never"}</td>
              <td className="small">
                {r.last_error ? (
                  <>
                    {r.status === "ok" && r.last_ok_at && r.last_error_at && r.last_ok_at > r.last_error_at && <strong>Fixed since. Earlier error: </strong>}
                    {r.last_error}
                    <div className="muted">{fmtET(r.last_error_at)}</div>
                  </>
                ) : (
                  <span className="muted">none</span>
                )}
              </td>
              <td className="small muted">{detailText(r.detail)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
