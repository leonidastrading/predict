"use client";

import { useMemo, useState } from "react";

// The paper book's positions, filtered in the browser as you click.
// Every number comes from the ledger; this only chooses which rows to show.

export interface TradeRow {
  key: string;
  desk: string;
  category: string;
  status: "open" | "closed";
  opened: string;
  openedMs: number;
  closed: string | null;
  legs: { callId: number; venue: string; title: string; side: string; contracts: number; avgPrice: string; outcome: string | null }[];
  staked: number;
  fees: number;
  pnl: number | null;
}

const money = (n: number) => `${n < 0 ? "-" : ""}$${Math.abs(n).toFixed(2)}`;

function Chips({ label, options, value, onChange }: { label: string; options: string[]; value: string; onChange: (v: string) => void }) {
  return (
    <div style={{ display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
      <span className="muted small">{label}</span>
      {["", ...options].map((o) => (
        <button
          key={o || "all"}
          type="button"
          className={value === o ? "" : "secondary"}
          aria-pressed={value === o}
          onClick={() => onChange(o)}
          style={{ padding: "2px 10px", fontSize: 13 }}
        >
          {o || "all"}
        </button>
      ))}
    </div>
  );
}

export function TradeTable({ rows }: { rows: TradeRow[] }) {
  const [desk, setDesk] = useState("");
  const [status, setStatus] = useState("");
  const [category, setCategory] = useState("");
  const [venue, setVenue] = useState("");
  const desks = useMemo(() => [...new Set(rows.map((r) => r.desk))].sort(), [rows]);
  const categories = useMemo(() => [...new Set(rows.map((r) => r.category))].sort(), [rows]);
  const venues = useMemo(() => [...new Set(rows.flatMap((r) => r.legs.map((l) => l.venue)))].sort(), [rows]);
  const shown = rows.filter(
    (r) =>
      (!desk || r.desk === desk) &&
      (!status || r.status === status) &&
      (!category || r.category === category) &&
      (!venue || r.legs.some((l) => l.venue === venue)),
  );
  const closed = shown.filter((r) => r.pnl !== null);
  const pnl = closed.reduce((s, r) => s + (r.pnl ?? 0), 0);
  const staked = shown.reduce((s, r) => s + r.staked, 0);
  const fees = shown.reduce((s, r) => s + r.fees, 0);
  const wins = closed.filter((r) => (r.pnl ?? 0) > 0).length;

  return (
    <div>
      <div style={{ display: "grid", gap: 6, margin: "8px 0" }}>
        <Chips label="Desk" options={desks} value={desk} onChange={setDesk} />
        <Chips label="Status" options={["open", "closed"]} value={status} onChange={setStatus} />
        <Chips label="Category" options={categories} value={category} onChange={setCategory} />
        <Chips label="Venue" options={venues} value={venue} onChange={setVenue} />
      </div>
      <p className="small" aria-live="polite">
        <strong>{shown.length}</strong> position{shown.length === 1 ? "" : "s"} shown · staked {money(staked)} including
        fees of {money(fees)} · {closed.length} closed{closed.length ? `, ${wins} with a profit` : ""} · profit or loss
        after fees <strong>{money(pnl)}</strong>
      </p>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Opened</th>
              <th>Desk</th>
              <th>Position</th>
              <th className="num">Staked</th>
              <th className="num">Fees</th>
              <th>Status</th>
              <th className="num">Profit or loss</th>
            </tr>
          </thead>
          <tbody>
            {shown.length === 0 && (
              <tr>
                <td colSpan={7} className="muted">
                  No positions match.
                </td>
              </tr>
            )}
            {shown.map((r) => (
              <tr key={r.key}>
                <td className="small">{r.opened}</td>
                <td>{r.desk}</td>
                <td className="small">
                  {r.legs.map((l) => (
                    <div key={l.callId}>
                      <a href={`/calls/${l.callId}`}>
                        {l.side} {l.contracts.toLocaleString()} at {l.avgPrice}
                      </a>{" "}
                      · {l.venue} · {l.title}
                      {l.outcome ? ` · result: ${l.outcome}` : ""}
                    </div>
                  ))}
                </td>
                <td className="num">{money(r.staked)}</td>
                <td className="num">{money(r.fees)}</td>
                <td className="small">{r.status === "closed" ? `closed ${r.closed ?? ""}` : "open"}</td>
                <td className="num">{r.pnl === null ? "" : money(r.pnl)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
