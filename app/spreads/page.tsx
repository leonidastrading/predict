import Link from "next/link";
import { aiKeyPresent, spentOn } from "@/lib/ai";
import { pct } from "@/lib/num";
import { getSettings } from "@/lib/settings";
import { ago, fmtET } from "@/lib/time";
import { PAIR_RULES, activePairs, listPairs, queueCounts, type PairRow } from "@/desks/gap/pairs";
import { pairDisplays } from "@/desks/gap/scan";
import { GAP_RULES } from "@/rules/gap";
import { KALSHI_FEE_RULES } from "@/rules/fees";
import { SPREAD_STUDY, lagByFeed, spreadStudy, summarize } from "@/desks/news/spreads";
import { intlComparisons } from "@/jobs/polyintl";
import { POLYINTL_RULES } from "@/sources/polyintl";
import { VENUE_LABEL } from "@/venues/types";

export const dynamic = "force-dynamic";

const yesNo = (b: boolean | null) => (b === null ? "not checked" : b ? "yes" : "no");
const price = (p: number | null | undefined) => (p === null || p === undefined ? "none" : pct(p, 1));

function Checks({ p }: { p: PairRow }) {
  if (p.stage === "triage") return null;
  return (
    <ul className="small" style={{ margin: "6px 0 0", paddingLeft: 18 }}>
      <li>
        Same outcome: <strong>{yesNo(p.sameOutcome)}</strong>. {p.sameOutcomeWhy}
      </li>
      <li>
        Same resolution source and rules: <strong>{yesNo(p.sameRules)}</strong>. {p.sameRulesWhy}
      </li>
      <li>
        Same deadline: <strong>{yesNo(p.sameDeadline)}</strong>. {p.sameDeadlineWhy}
      </li>
      {p.residualRisk && <li>Where the two could settle differently: {p.residualRisk}</li>}
    </ul>
  );
}

function MarketLinks({ p }: { p: PairRow }) {
  return (
    <>
      <div>
        <span className="chip">Kalshi</span>{" "}
        <Link href={`/markets/kalshi/${encodeURIComponent(p.kalshiMarketId)}`}>{p.kalshiTitle}</Link>
      </div>
      <div>
        <span className="chip">Polymarket US</span>{" "}
        <Link href={`/markets/polyus/${encodeURIComponent(p.polyusMarketId)}`}>{p.polyusTitle}</Link>
      </div>
    </>
  );
}

export default async function SpreadsPage() {
  const [active, nearFinal, queue, settings, spent] = await Promise.all([
    activePairs(),
    listPairs("near_miss", 150),
    queueCounts(),
    getSettings(),
    spentOn(),
  ]);
  const shown = await pairDisplays(active);
  const study = await spreadStudy();
  const sum = summarize(study);
  const intl = await intlComparisons();
  const intlRows = intl.rows
    .filter((r) => r.ourMid !== null)
    .sort((a, b) => Math.abs(b.theirP - b.ourMid!) - Math.abs(a.theirP - a.ourMid!));
  const intlBig = intlRows.filter((r) => Math.abs(r.theirP - r.ourMid!) >= POLYINTL_RULES.flagAt).length;
  const c = (v: number | null) => (v === null ? "none" : `${v >= 0 ? "+" : "-"}${Math.abs(v * 100).toFixed(1)}¢`);
  const hasKey = aiKeyPresent();

  return (
    <>
      <h1>Cross-venue spreads</h1>
      <p className="lead">
        The same question priced differently on Kalshi and Polymarket US. A pair counts only when an AI check, shown
        beside it, finds the same outcome, the same resolution source and rules, and the same deadline. A spread counts only
        after both venues&apos; asks and fees.
      </p>

      {!hasKey && (
        <div className="alert">
          Matching is waiting for the Anthropic key. Set <span className="mono">ANTHROPIC_API_KEY</span> in Vercel and
          redeploy. Candidate pairs are being queued meanwhile; nothing is lost.
        </div>
      )}
      {!KALSHI_FEE_RULES.rateConfirmed && (
        <div className="note small" style={{ marginTop: 8 }}>
          Kalshi&apos;s fee rate ({KALSHI_FEE_RULES.takerRate}) is <strong>not confirmed</strong>: it comes from a worked
          example in Kalshi&apos;s API documentation, because Kalshi&apos;s fee schedule page blocks automated reads. Spreads
          and paper results use it for now. The rules cannot be frozen until it is checked.
        </div>
      )}

      <div className="grid" style={{ marginTop: 12 }}>
        <div className="card">
          <div className="stat">{active.length}</div>
          <div className="muted small">confirmed pairs being scanned</div>
        </div>
        <div className="card">
          <div className="stat">{(queue.triage + queue.final).toLocaleString()}</div>
          <div className="muted small">
            candidate pairs waiting ({queue.triage.toLocaleString()} for the first pass, {queue.final.toLocaleString()} for
            the careful check)
          </div>
        </div>
        <div className="card">
          <div className="stat">
            ${spent.toFixed(2)} <span className="muted small">of ${settings.ai.dailyCapUsd.toFixed(2)}</span>
          </div>
          <div className="muted small">AI spend today. At the cap, checks wait for midnight ET.</div>
        </div>
      </div>

      <h2>Confirmed pairs</h2>
      {shown.length === 0 ? (
        <div className="note muted">None yet. Pairs appear here once the AI check has confirmed them.</div>
      ) : (
        shown.map(({ pair, kalshi, polyus, assessment }) => {
          const best = assessment?.best ?? null;
          return (
            <div key={pair.decisionId} id={`pair-${pair.decisionId}`} className="card" style={{ marginBottom: 12 }}>
              <MarketLinks p={pair} />
              <p className="small" style={{ margin: "8px 0 0" }}>
                <strong>Why they match:</strong> {pair.summary}
                {pair.polarity === "inverted" ? " (The two are worded the opposite way: YES on one is NO on the other.)" : ""}
              </p>
              <Checks p={pair} />
              <div className="table-wrap" style={{ marginTop: 10 }}>
                <table>
                  <thead>
                    <tr>
                      <th>Venue</th>
                      <th className="num">Yes bid</th>
                      <th className="num">Yes ask</th>
                      <th>Order book read</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <td>Kalshi</td>
                      <td className="num">{price(kalshi?.yesBid)}</td>
                      <td className="num">{price(kalshi?.yesAsk)}</td>
                      <td className="small">{kalshi ? fmtET(kalshi.readAt) : "not yet"}</td>
                    </tr>
                    <tr>
                      <td>Polymarket US</td>
                      <td className="num">{price(polyus?.yesBid)}</td>
                      <td className="num">{price(polyus?.yesAsk)}</td>
                      <td className="small">{polyus ? fmtET(polyus.readAt) : "not yet"}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
              <p className="small" style={{ margin: "8px 0 0" }}>
                {!assessment ? (
                  <span className="muted">Waiting for the first order-book snapshots of both markets.</span>
                ) : best ? (
                  <>
                    <span className="chip ok">spread after fees</span> Buying {best.sideA.toUpperCase()} on Kalshi and{" "}
                    {best.sideB.toUpperCase()} on Polymarket US locks in about{" "}
                    {(best.gap.edgePerContract * 100).toFixed(1)} cents a contract on {best.gap.contracts} contracts at
                    the ${GAP_RULES.referenceStake} reference stake.
                  </>
                ) : (
                  <>
                    <span className="chip">no call</span> Prices are about{" "}
                    {assessment.quoted === null ? "not comparable" : `${(assessment.quoted * 100).toFixed(1)} cents apart`};{" "}
                    {assessment.blocked}.
                  </>
                )}
              </p>
              <p className="muted small" style={{ margin: "6px 0 0" }}>
                Checked {fmtET(pair.decidedAt)} by {pair.aiModel} (prompt {pair.promptVersion}). Uses the last logged
                order books; the scan itself reads both books fresh every 30 minutes.
              </p>
            </div>
          );
        })
      )}

      <h2>Near-misses rejected, and why</h2>
      {nearFinal.length === 0 ? (
        <div className="note muted">None yet.</div>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Pair</th>
                <th>Why it is not a match</th>
                <th>Checked</th>
              </tr>
            </thead>
            <tbody>
              {nearFinal.map((p) => (
                <tr key={p.decisionId} id={`pair-${p.decisionId}`}>
                  <td>
                    <MarketLinks p={p} />
                  </td>
                  <td className="small">
                    {p.summary}
                    <Checks p={p} />
                  </td>
                  <td className="small">
                    {ago(p.decidedAt)}
                    <div className="muted">{p.stage === "final" ? "careful check" : "first pass"}</div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="muted small">
        Showing the latest 150 near-misses. Markets closing within {PAIR_RULES.minHoursToClose} hours are not matched,
        so daily markets (crypto prices, weather) are left out for now.
      </p>

      <h2>Against international Polymarket (reference only)</h2>
      <p className="small muted">
        International Polymarket (polymarket.com) cannot be used from the US, so it is never a place for calls. Its prices
        are read every hour and matched to watched Kalshi and Polymarket US markets by their wording, the numbers they
        name and their deadlines. A match by wording is not a checked match: read both questions before trusting a
        difference. {intl.runAt ? `Last read ${fmtET(intl.runAt)}.` : "Not read yet."} {intlRows.length.toLocaleString()}{" "}
        market(s) matched with a price on both sides, {intlBig.toLocaleString()} differing by{" "}
        {Math.round(POLYINTL_RULES.flagAt * 100)} points or more. Largest differences first.
      </p>
      {intlRows.length > 0 && (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Our market</th>
                <th>International question</th>
                <th className="num">Our price</th>
                <th className="num">International</th>
                <th className="num">Difference</th>
              </tr>
            </thead>
            <tbody>
              {intlRows.slice(0, 60).map((r) => (
                <tr key={`${r.venue}:${r.marketId}`}>
                  <td>
                    <Link href={`/markets/${r.venue}/${encodeURIComponent(r.marketId)}`}>{r.title}</Link>
                    <div className="muted small">{VENUE_LABEL[r.venue as keyof typeof VENUE_LABEL] ?? r.venue}</div>
                  </td>
                  <td>
                    {r.theirUrl ? (
                      <a href={r.theirUrl} target="_blank" rel="noreferrer">
                        {r.theirQuestion}
                      </a>
                    ) : (
                      r.theirQuestion
                    )}
                    <div className="muted small">wording match {r.matchScore === null ? "" : pct(r.matchScore, 0)}</div>
                  </td>
                  <td className="num">{price(r.ourMid)}</td>
                  <td className="num">{price(r.theirP)}</td>
                  <td className="num">
                    {r.theirP - r.ourMid! >= 0 ? "+" : "−"}
                    {Math.abs((r.theirP - r.ourMid!) * 100).toFixed(1)} points
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <h2>Around the news: do spreads widen?</h2>
      <p className="small muted">
        A study from the logged prices, not a desk. For every headline the news desk judged to bear directly on a market:
        the market&apos;s bid-ask spread just before the headline was first seen, and {SPREAD_STUDY.afterMinutes.join(", ")}{" "}
        minutes after; and, when the market has a twin on the other venue, the cross-venue spread at the same moments.
        Prices change in steps, so the price at a moment is the last one logged before it.{" "}
        {sum.events === 1 ? "1 headline" : `${sum.events} headlines`} so far ({sum.pairedEvents} on a market with a twin).
      </p>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>After the news</th>
              <th className="num">Bid-ask: measured</th>
              <th className="num">Wider</th>
              <th className="num">Narrower</th>
              <th className="num">Median change</th>
              <th className="num">Cross-venue: measured</th>
              <th className="num">Wider</th>
              <th className="num">Median change</th>
            </tr>
          </thead>
          <tbody>
            {SPREAD_STUDY.afterMinutes.map((m, i) => (
              <tr key={m}>
                <td>{m} minutes</td>
                <td className="num">{sum.measured[i]}</td>
                <td className="num">{sum.widened[i]}</td>
                <td className="num">{sum.narrowed[i]}</td>
                <td className="num">{c(sum.medianChange[i] ?? null)}</td>
                <td className="num">{sum.pairedMeasured[i]}</td>
                <td className="num">{sum.pairedWidened[i]}</td>
                <td className="num">{c(sum.pairedMedianChange[i] ?? null)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <h3>How fast markets move after a headline, by feed</h3>
      <p className="small muted">
        Minutes from the headline (the feed&apos;s own time, or when this tool first saw it if that was earlier) to the
        market&apos;s first move of at least {Math.round(SPREAD_STUDY.moveAtLeast * 100)} cents, within{" "}
        {SPREAD_STUDY.lagWindowMinutes} minutes. &quot;Before we saw it&quot; counts moves that came before this tool first
        saw the headline: news the market had already.
      </p>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Feed</th>
              <th className="num">Headlines</th>
              <th className="num">Market moved</th>
              <th className="num">Median minutes to move</th>
              <th className="num">Moved before we saw it</th>
            </tr>
          </thead>
          <tbody>
            {lagByFeed(study).length === 0 && (
              <tr>
                <td colSpan={5} className="muted">
                  None yet.
                </td>
              </tr>
            )}
            {lagByFeed(study).map((f) => (
              <tr key={f.feed}>
                <td>{f.feed}</td>
                <td className="num">{f.headlines}</td>
                <td className="num">{f.moved}</td>
                <td className="num">{f.medianLagMinutes === null ? "none" : f.medianLagMinutes}</td>
                <td className="num">{f.movedBeforeSeen}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {study.length > 0 && (
        <details>
          <summary className="small">Each headline ({study.length})</summary>
          <div className="table-wrap">
            <table className="small">
              <thead>
                <tr>
                  <th>First seen (ET)</th>
                  <th>Headline and market</th>
                  <th className="num">Bid-ask before, then {SPREAD_STUDY.afterMinutes.join(" / ")} min</th>
                  <th className="num">Cross-venue before, then after</th>
                </tr>
              </thead>
              <tbody>
                {study.slice(0, 100).map((e) => (
                  <tr key={`${e.newsId}-${e.venue}-${e.marketId}`}>
                    <td>{fmtET(e.firstSeenAt)}</td>
                    <td>
                      {e.headline}
                      <div className="muted">{e.title}</div>
                    </td>
                    <td className="num">{e.bidAsk.map((v) => (v === null ? "none" : `${(v * 100).toFixed(1)}¢`)).join(" → ")}</td>
                    <td className="num">
                      {e.crossVenue ? e.crossVenue.map((v) => (v === null ? "none" : `${(v * 100).toFixed(1)}¢`)).join(" → ") : "no twin"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}
    </>
  );
}
