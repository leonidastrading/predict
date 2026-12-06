import { deskLabel } from "@/lib/desks";
import Link from "next/link";
import { notFound } from "next/navigation";
import { revalidatePath } from "next/cache";
import { addCallNote, loadNotes } from "@/lib/calls";
import { statusOf } from "@/lib/callStatus";
import { buildLedger, loadExitSnapshots } from "@/lib/ledger";
import { ExitCell, TakeProfitNote, partialNote, signedUsd } from "@/components/ExitCell";
import { exitDays, type ExitValue } from "@/rules/measures";
import { pct, usd } from "@/lib/num";
import { fmtET, timeLeft } from "@/lib/time";
import { VENUE_LABEL } from "@/venues/types";

export const dynamic = "force-dynamic";

async function saveNote(form: FormData) {
  "use server";
  const id = Number(form.get("callId"));
  const kind = form.get("kind") === "correction" ? "correction" : "note";
  const body = String(form.get("body") ?? "");
  if (!Number.isInteger(id) || id <= 0) throw new Error("unknown call");
  await addCallNote(id, kind, body, "owner");
  revalidatePath(`/calls/${id}`);
}

const cents = (p: number | null) => (p === null ? "none" : pct(p, 1));

export default async function CallPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const callId = Number(id);
  if (!Number.isInteger(callId)) notFound();
  const ledger = await buildLedger({ exits: true });
  const c = ledger.calls.find((x) => x.id === callId);
  if (!c) notFound();
  const days = c.repeatOf === null && c.fillPossible
    ? exitDays(
        { side: c.side, fillContracts: c.fillContracts, fillCost: c.fillCost, fillFee: c.fillFee, feeTerms: c.feeTerms, entryPrice: c.entryPrice },
        await loadExitSnapshots(c.id),
      )
    : [];
  const notes = await loadNotes(callId);
  const legs = c.groupId ? ledger.calls.filter((x) => x.groupId === c.groupId && x.id !== c.id) : [];
  const position = ledger.positions.find((p) => p.legs.some((l) => l.callId === c.id));
  const skipped = ledger.skipped.find((s) => s.callIds.includes(c.id));
  const st = statusOf(c);
  const sideProb = c.side === "yes" ? c.ourProbYes : 1 - c.ourProbYes;

  return (
    <>
      <h1>
        Call {c.id}: {c.side.toUpperCase()} on {c.title}
      </h1>
      <p className="lead">
        {VENUE_LABEL[c.venue]} ·{" "}
        <Link href={`/markets/${c.venue}/${encodeURIComponent(c.marketId)}`} className="mono">
          {c.marketId}
        </Link>{" "}
        · desk: {deskLabel(c.desk)} · made {fmtET(c.madeAt)} · <span className={`chip ${st.tone}`}>{st.text}</span>{" "}
        {c.trial && <span className="chip">trial (rules not frozen)</span>}
      </p>
      {c.repeatOf !== null && (
        <div className="note small">
          This repeats <Link href={`/calls/${c.repeatOf}`}>call {c.repeatOf}</Link> (same desk, market and side within 24
          hours). It is counted, but scored and traded once, on the first call.
        </div>
      )}

      <div className="grid" style={{ marginTop: 12 }}>
        <div className="card">
          <div className="muted small">Our probability of YES</div>
          <div className="stat">{pct(c.ourProbYes, 1)}</div>
          <div className="muted small">
            So about {pct(sideProb, 1)} for the side called ({c.side.toUpperCase()}).
          </div>
        </div>
        <div className="card">
          <div className="muted small">The market at that moment (YES)</div>
          <div className="stat">{c.yesMid === null ? "no two-sided price" : pct(c.yesMid, 1)}</div>
          <div className="muted small">
            bid {cents(c.yesBid)} · ask {cents(c.yesAsk)} · last {cents(c.lastPrice)}
            <br />
            order book read {fmtET(c.snapshotReadAt)}
          </div>
        </div>
        <div className="card">
          <div className="muted small">Edge after fees</div>
          <div className="stat">{c.edgeAfterFees === null ? "none" : `${(c.edgeAfterFees * 100).toFixed(1)}¢ a contract`}</div>
          <div className="muted small">Exit rule: {c.exitRule}.</div>
        </div>
      </div>

      <h2>Why</h2>
      <div className="note">{c.reasons}</div>

      <h2>Sources</h2>
      {c.sources.length === 0 ? (
        <div className="note muted">None recorded.</div>
      ) : (
        <ul className="small">
          {c.sources.map((s, i) => (
            <li key={i}>
              {s.url ? <a href={s.url}>{s.title}</a> : s.title} · first seen {fmtET(s.firstSeenAt)}
            </li>
          ))}
        </ul>
      )}

      <h2>Paper fill logged with the call</h2>
      {c.fillPossible ? (
        <>
          <p className="small">
            Bought {c.fillContracts.toLocaleString()} contracts of {c.side.toUpperCase()} at an average of{" "}
            {cents(c.fillAvgPrice)} for {usd(c.fillCost)}, plus a fee of {usd(c.fillFee)}. Filled at the asks shown in the
            order book, never for more than was shown
            {c.fillLimitedBy ? ` (limited by: ${c.fillLimitedBy})` : ""}.
          </p>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th className="num">Price paid</th>
                  <th className="num">Contracts</th>
                </tr>
              </thead>
              <tbody>
                {c.fillParts.map((p, i) => (
                  <tr key={i}>
                    <td className="num">{pct(p.price, 1)}</td>
                    <td className="num">{p.qty.toLocaleString()}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      ) : (
        <div className="note">No fill was possible: {c.fillLimitedBy || "no reason recorded"}.</div>
      )}
      <p className="muted small">
        Fee terms used: {c.feeTerms.source}; coefficient {c.feeTerms.theta ?? "not known"} in coefficient x contracts x price
        x (1 - price).
      </p>

      <h2>If sold early (known only afterwards)</h2>
      {c.repeatOf !== null ? (
        <div className="note muted">This call repeats call {c.repeatOf}; see that call.</div>
      ) : !c.fillPossible ? (
        <div className="note muted">No paper fill, so nothing to sell.</div>
      ) : (
        <>
          <ExitCell best={c.bestExit} worst={c.worstExit} closeTime={c.currentCloseTime} />
          <TakeProfitNote tp={c.takeProfit} applies={c.takeProfitApplies} />
          {days.length > 0 && (
            <div className="table-wrap" style={{ marginTop: 8 }}>
              <table>
                <thead>
                  <tr>
                    <th>Day (ET)</th>
                    <th className="num">Highest bid</th>
                    <th className="num">If sold then</th>
                    <th className="num">Lowest bid</th>
                    <th className="num">If sold then</th>
                    <th className="num">Last bid</th>
                    <th className="num">If sold then</th>
                    <th>Time left at the day&apos;s high</th>
                  </tr>
                </thead>
                <tbody>
                  {days.map((d) => (
                    <tr key={d.day}>
                      <td className="nowrap">{d.day}</td>
                      <ExitCols v={d.high} />
                      <ExitCols v={d.low} />
                      <ExitCols v={d.last} />
                      <td className="small nowrap">{c.currentCloseTime ? (timeLeft(c.currentCloseTime, d.high.at) ?? "closed") : "not known"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <p className="muted small">
            What selling all {c.fillContracts.toLocaleString()} contracts would have made or lost at each price this tool
            logged between the call and the close: sold into our side&apos;s bids shown, best first, after the buying and
            the selling fee (the selling fee uses the same formula as the buying fee). A price read from a venue&apos;s
            market list shows no depth, so the whole fill is counted at its best bid there. Prices are logged every few
            minutes at most, so a brief spike between reads is missed. This is a yardstick known only afterwards: it never
            changes the call, its score or the paper book, which holds every call to its result.
          </p>
        </>
      )}

      <h2>Order book at that moment (YES side)</h2>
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
            {Array.from({ length: Math.max(c.yesBids.length, c.yesAsks.length, 1) }).map((_, i) => (
              <tr key={i}>
                <td className="num">{c.yesBids[i] ? pct(c.yesBids[i]![0], 1) : ""}</td>
                <td className="num">{c.yesBids[i]?.[1]?.toLocaleString() ?? ""}</td>
                <td className="num">{c.yesAsks[i] ? pct(c.yesAsks[i]![0], 1) : ""}</td>
                <td className="num">{c.yesAsks[i]?.[1]?.toLocaleString() ?? ""}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {legs.length > 0 && (
        <>
          <h2>The other side of this idea</h2>
          <ul className="small">
            {legs.map((l) => (
              <li key={l.id}>
                <Link href={`/calls/${l.id}`}>Call {l.id}</Link>: {l.side.toUpperCase()} on {l.title} ({VENUE_LABEL[l.venue]})
              </li>
            ))}
          </ul>
        </>
      )}

      <h2>Result and score</h2>
      {c.resolution ? (
        <p className="small">
          The venue published: <strong>{c.resolution.outcome}</strong>
          {c.resolution.settlementValue !== null ? ` (YES pays ${usd(c.resolution.settlementValue)} a contract)` : ""}, result
          time {fmtET(c.resolution.resolvedAt)}, first seen {fmtET(c.resolution.seenAt)}. Source: {c.resolution.source}.
        </p>
      ) : (
        <p className="small muted">The venue has not published a result yet.</p>
      )}
      {c.score.scored ? (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Measure (lower is better)</th>
                <th className="num">Ours</th>
                <th className="num">The market&apos;s</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>Brier score</td>
                <td className="num">{c.score.brierOurs!.toFixed(4)}</td>
                <td className="num">{c.score.brierMarket!.toFixed(4)}</td>
              </tr>
              <tr>
                <td>Log loss</td>
                <td className="num">{c.score.logLossOurs!.toFixed(4)}</td>
                <td className="num">{c.score.logLossMarket!.toFixed(4)}</td>
              </tr>
            </tbody>
          </table>
        </div>
      ) : (
        <p className="small">
          Not scored{c.score.reason ? `: ${c.score.reason}` : ""}.
        </p>
      )}
      {c.hit !== null && <p className="small">The side bought {c.hit ? "won" : "lost"}.</p>}
      <p className="small">
        Closing line:{" "}
        {c.clv !== null
          ? `the last two-sided price logged before the close (${fmtET(c.closeReadAt)}) put our side at ${cents(
              c.side === "yes" ? c.closeYesMid : 1 - c.closeYesMid!,
            )}, against the ${cents(c.entryPrice)} paid: ${c.clv >= 0 ? "+" : "-"}${Math.abs(c.clv * 100).toFixed(1)}¢ a contract before fees.`
          : c.moveSoFar !== null
            ? `the market is still open. At the latest logged price (${fmtET(c.latestReadAt)}) our side stands at ${cents(
                c.side === "yes" ? c.latestYesMid : 1 - c.latestYesMid!,
              )}, against the ${cents(c.entryPrice)} paid: ${c.moveSoFar >= 0 ? "+" : "-"}${Math.abs(c.moveSoFar * 100).toFixed(1)}¢ so far. Not final.`
            : `none (${c.clvReason || "not known"}).`}{" "}
        These later prices only measure the call; they never change it.
      </p>
      <p className="small">
        Paper book:{" "}
        {position
          ? position.status === "closed"
            ? `position closed ${fmtET(position.closedAt)} with ${usd(position.pnl)} after fees.`
            : `position open, ${usd(position.cost + position.fees)} staked including fees.`
          : skipped
            ? `not taken (${skipped.reason}).`
            : c.repeatOf !== null
              ? "a repeat is not traded again."
              : "no position."}
      </p>

      <h2>Notes and corrections</h2>
      {notes.length === 0 ? (
        <div className="note muted">None.</div>
      ) : (
        <ul className="small">
          {notes.map((n) => (
            <li key={n.id}>
              <span className={`chip ${n.kind === "correction" ? "warn" : ""}`}>{n.kind}</span> {fmtET(n.at)} by {n.author}:{" "}
              {n.body}
            </li>
          ))}
        </ul>
      )}
      <form action={saveNote} className="card" style={{ marginTop: 10 }}>
        <input type="hidden" name="callId" value={c.id} />
        <label>
          Add a note. The call itself cannot be changed; a correction is kept beside it with its own time.
          <textarea name="body" rows={3} required />
        </label>
        <div style={{ display: "flex", gap: 10, alignItems: "center", marginTop: 8, flexWrap: "wrap" }}>
          <label style={{ flexDirection: "row", gap: 6, alignItems: "center" }}>
            <input type="radio" name="kind" value="note" defaultChecked /> Note
          </label>
          <label style={{ flexDirection: "row", gap: 6, alignItems: "center" }}>
            <input type="radio" name="kind" value="correction" /> Correction
          </label>
          <button type="submit">Add</button>
        </div>
      </form>

      <h2>Record details</h2>
      <p className="muted small">
        AI model: {c.aiModel ?? "none"} · prompt version: {c.promptVersion ?? "none"} · rules version:{" "}
        <span className="mono">{c.rulesVersion}</span> · snapshot number {c.snapshotId} · catalogue category {c.category} ·
        tradable in MI: {c.tradableInMi ? "yes" : "no"}
        {c.groupId ? ` · idea ${c.groupId}` : ""}
      </p>
    </>
  );
}

function ExitCols({ v }: { v: ExitValue }) {
  const note = partialNote(v);
  return (
    <>
      <td className="num">{pct(v.bid, 1)}</td>
      <td className="num">
        <span className={v.pnl > 0 ? "up" : v.pnl < 0 ? "down" : ""}>{signedUsd(v.pnl)}</span>
        {note && <div className="muted small">{note}</div>}
      </td>
    </>
  );
}
