import { BASE_RULES } from "@/desks/base/rules";
import { DATA_RULES } from "@/desks/data/rules";
import { WEATHER_RULES } from "@/desks/data/weatherRules";
import { NEWS_FEEDS, NEWS_RULES } from "@/desks/news/rules";
import { revalidatePath } from "next/cache";
import { CATEGORIES } from "@/lib/categories";
import { healthView, recentEvents, reportFailure, reportOk } from "@/lib/health";
import { getSettings, setSetting } from "@/lib/settings";
import { fmtET } from "@/lib/time";
import { HealthTable } from "@/components/HealthPanel";
import { pickWatchlist } from "@/jobs/books";
import { ODDS_RULES } from "@/desks/odds/rules";
import { AI_PRICES, aiKeyPresent, groupCapUsd, spendByPurpose, spentOn } from "@/lib/ai";
import { KALSHI_FEE_RULES, POLYUS_FEE_RULES } from "@/rules/fees";
import { GAP_RULES } from "@/rules/gap";
import { MEASURE_RULES } from "@/rules/measures";
import { SCORING_RULES } from "@/rules/scoring";
import { RULES_FROZEN, freezeBlockers, rulesVersion } from "@/rules/version";

export const dynamic = "force-dynamic";

async function saveMi(form: FormData) {
  "use server";
  const blocked = CATEGORIES.filter((c) => form.get(`blocked_${c}`) === "on");
  const reviewedOn = String(form.get("reviewedOn") ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(reviewedOn)) throw new Error("Reviewed date must be YYYY-MM-DD");
  const cur = await getSettings();
  await setSetting(
    "mi_policy",
    { ...cur.mi_policy, blockedCategories: blocked, reviewedOn },
    "changed on the Settings page",
  );
  revalidatePath("/settings");
}

async function saveWatch(form: FormData) {
  "use server";
  const n = (k: string, min: number, max: number) => {
    const v = Number(form.get(k));
    if (!Number.isFinite(v) || v < min || v > max) throw new Error(`${k} must be between ${min} and ${max}`);
    return Math.round(v);
  };
  await setSetting(
    "watch",
    {
      maxWatched: n("maxWatched", 2, 2000),
      minVolume24h: n("minVolume24h", 0, 1_000_000),
      maxDaysToClose: n("maxDaysToClose", 1, 3650),
      minHoursToClose: n("minHoursToClose", 0, 720),
      includeSports: form.get("includeSports") === "on",
    },
    "changed on the Settings page",
  );
  // Apply the new settings straight away rather than at the next scheduled pick.
  try {
    const r = await pickWatchlist();
    await reportOk("job.watchlist", { watched: r.watched });
  } catch (e) {
    await reportFailure("job.watchlist", e);
  }
  revalidatePath("/settings");
}

async function saveCatalogueSettings(form: FormData) {
  "use server";
  await setSetting("catalogue", { includeSports: form.get("includeSports") === "on" }, "changed on the Settings page");
  revalidatePath("/settings");
}

async function saveBook(form: FormData) {
  "use server";
  const n = (k: string, min: number, max: number) => {
    const v = Number(form.get(k));
    if (!Number.isFinite(v) || v < min || v > max) throw new Error(`${k} must be between ${min} and ${max}`);
    return v;
  };
  const list = (k: string) =>
    String(form.get(k) ?? "")
      .split(",")
      .map((x) => x.trim().toLowerCase())
      .filter(Boolean);
  await setSetting(
    "book",
    {
      positionDollars: n("positionDollars", 1, 100_000),
      maxNewPerDay: Math.round(n("maxNewPerDay", 1, 1000)),
      desks: list("desks"),
      categories: CATEGORIES.filter((c) => form.get(`cat_${c}`) === "on"),
      includeNotTradableInMi: form.get("includeNotTradableInMi") === "on",
      startingCash: n("startingCash", 100, 10_000_000),
      minEdge: Math.round(n("minEdgeCents", 0, 50) * 10) / 1000,
      maxOpen: Math.round(n("maxOpen", 0, 100_000)),
      maxPerRelease: n("maxPerRelease", 0, 10_000_000),
    },
    "changed on the Settings page",
  );
  revalidatePath("/settings");
}

async function saveAi(form: FormData) {
  "use server";
  const cap = Number(form.get("dailyCapUsd"));
  if (!Number.isFinite(cap) || cap < 0 || cap > 1000) throw new Error("Daily cap must be between 0 and 1000 dollars");
  const newsPct = Number(form.get("newsSharePct"));
  if (!Number.isFinite(newsPct) || newsPct < 0 || newsPct > 100) throw new Error("The news desk's share must be between 0 and 100 percent");
  const oddsPct = Number(form.get("oddsSharePct"));
  if (!Number.isFinite(oddsPct) || oddsPct < 0 || newsPct + oddsPct > 100) throw new Error("The news desk's and the AI odds log's shares must add up to 100 percent or less");
  const cur = await getSettings();
  await setSetting("ai", { ...cur.ai, dailyCapUsd: cap, newsShare: newsPct / 100, oddsShare: oddsPct / 100 }, "changed on the Settings page");
  revalidatePath("/settings");
}

export default async function SettingsPage() {
  const [s, health, events, aiSpent, spend] = await Promise.all([getSettings(), healthView(), recentEvents(40), spentOn(), spendByPurpose()]);
  const blockers = freezeBlockers();
  return (
    <>
      <h1>Settings</h1>
      <p className="lead">
        Settings are not rules. Changing one is logged with the time and does not start a freeze.
      </p>

      <h2>Michigan availability</h2>
      <form action={saveMi} className="card">
        <p className="small muted">{s.mi_policy.note}</p>
        <p className="small">
          Categories blocked for Michigan residents (these stay off the main board; they can still be logged on paper as
          a study):
        </p>
        <div style={{ display: "flex", flexWrap: "wrap", gap: "6px 14px" }}>
          {CATEGORIES.map((c) => (
            <label key={c} style={{ flexDirection: "row", alignItems: "center", gap: 6, color: "var(--text)" }}>
              <input type="checkbox" name={`blocked_${c}`} defaultChecked={s.mi_policy.blockedCategories.includes(c)} />
              {c}
            </label>
          ))}
        </div>
        <p>
          <label>
            Last checked (YYYY-MM-DD)
            <input name="reviewedOn" defaultValue={s.mi_policy.reviewedOn} />
          </label>
        </p>
        <button type="submit">Save Michigan settings</button>
        <p className="small muted">
          After a change, each market gets a new catalogue version with the new tag on the next hourly pass.
        </p>
      </form>

      <h2>Watch list</h2>
      <form action={saveWatch} className="card">
        <div className="filters" style={{ display: "flex", flexWrap: "wrap", gap: 10 }}>
          <label>
            Most watched markets (both venues)
            <input name="maxWatched" type="number" defaultValue={s.watch.maxWatched} />
          </label>
          <label>
            Lowest daily volume to watch (contracts)
            <input name="minVolume24h" type="number" defaultValue={s.watch.minVolume24h} />
          </label>
          <label>
            Closing within (days)
            <input name="maxDaysToClose" type="number" defaultValue={s.watch.maxDaysToClose} />
          </label>
          <label>
            Not closing within (hours)
            <input name="minHoursToClose" type="number" defaultValue={s.watch.minHoursToClose} />
          </label>
          <label style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <input type="checkbox" name="includeSports" defaultChecked={s.watch.includeSports} />
            Watch sports too (paper study)
          </label>
        </div>
        <button type="submit">Save watch list settings</button>
        <p className="small muted">
          Saving picks the watch list again straight away. It is also re-picked for each venue as soon as that
          venue&apos;s hourly pass finishes.
        </p>
      </form>

      <h2>Catalogue</h2>
      <form action={saveCatalogueSettings} className="card">
        <label style={{ flexDirection: "row", alignItems: "center", gap: 6, color: "var(--text)" }}>
          <input type="checkbox" name="includeSports" defaultChecked={s.catalogue.includeSports} />
          Catalogue sports markets (paper study only; Michigan blocks them)
        </label>
        <p className="small muted">
          Off by default. Sports are over half of both venues&apos; markets and would fill a small database within days.
          How many were skipped is shown in Source health.
        </p>
        <button type="submit">Save catalogue settings</button>
      </form>

      <h2>Paper book</h2>
      <form action={saveBook} className="card">
        <p className="small muted">
          The book decides which calls become paper positions and how big. Changing it re-runs the book from the same
          calls. It never changes a call or its score.
        </p>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 10 }}>
          <label>
            Dollars per position (fees included)
            <input name="positionDollars" type="number" step="1" defaultValue={s.book.positionDollars} />
          </label>
          <label>
            Most new positions a day
            <input name="maxNewPerDay" type="number" step="1" defaultValue={s.book.maxNewPerDay} />
          </label>
          <label>
            Desks to take (comma-separated; empty means all)
            <input name="desks" defaultValue={s.book.desks.join(", ")} placeholder="gap" />
          </label>
          <label>
            Starting paper cash ($)
            <input name="startingCash" type="number" step="100" defaultValue={s.book.startingCash} />
          </label>
          <label>
            Smallest edge to take (cents a contract after fees; 0 takes every call)
            <input name="minEdgeCents" type="number" step="0.5" defaultValue={Math.round(s.book.minEdge * 1000) / 10} />
          </label>
          <label>
            Most positions open at once (0 means no limit)
            <input name="maxOpen" type="number" step="1" defaultValue={s.book.maxOpen} />
          </label>
          <label>
            Most dollars open on one release or event (0 means no limit)
            <input name="maxPerRelease" type="number" step="50" defaultValue={s.book.maxPerRelease} />
          </label>
        </div>
        <p className="small muted">
          A position the book cannot pay for from its paper cash is skipped; the money comes back when the position
          settles, never before.
        </p>
        <p className="small" style={{ marginBottom: 4 }}>
          Categories to take (none ticked means all):
        </p>
        <div style={{ display: "flex", flexWrap: "wrap", gap: "6px 14px" }}>
          {CATEGORIES.map((c) => (
            <label key={c} style={{ flexDirection: "row", alignItems: "center", gap: 6, color: "var(--text)" }}>
              <input type="checkbox" name={`cat_${c}`} defaultChecked={s.book.categories.includes(c)} />
              {c}
            </label>
          ))}
        </div>
        <p>
          <label style={{ flexDirection: "row", alignItems: "center", gap: 6, color: "var(--text)" }}>
            <input type="checkbox" name="includeNotTradableInMi" defaultChecked={s.book.includeNotTradableInMi} />
            Also take markets not tradable in Michigan (paper study only)
          </label>
        </p>
        <button type="submit">Save book settings</button>
      </form>

      <h2>AI research</h2>
      <form action={saveAi} className="card">
        <p className="small">
          Anthropic key: <strong>{aiKeyPresent() ? "set" : "not set"}</strong>
          {aiKeyPresent() ? "." : ". Add ANTHROPIC_API_KEY in Vercel and redeploy; matching waits until then."} Spent today:{" "}
          <strong>${aiSpent.toFixed(2)}</strong> of ${s.ai.dailyCapUsd.toFixed(2)}.
        </p>
        <label>
          Daily spend cap (US dollars). Research that reaches it waits for the reset at midnight ET; it is never dropped.
          <input name="dailyCapUsd" type="number" step="0.5" defaultValue={s.ai.dailyCapUsd} />
        </label>
        <label>
          Share of the cap kept for the news desk (percent). Cross-venue matching has what the news desk and the AI odds
          log leave, so none of them can use up another&apos;s part.
          <input name="newsSharePct" type="number" step="5" min="0" max="100" defaultValue={Math.round(s.ai.newsShare * 100)} />
        </label>
        <label>
          Share of the cap kept for the AI odds log (percent; 0 stops it): now ${groupCapUsd("odds", s.ai).toFixed(2)} a day at most.
          <input name="oddsSharePct" type="number" step="5" min="0" max="100" defaultValue={Math.round(s.ai.oddsShare * 100)} />
        </label>
        <p className="small muted">
          Models: {ODDS_RULES.ai.model} for the AI odds log; {s.ai.triageModel} for the cheap first pass, {s.ai.finalModel} for the careful check (with
          Anthropic&apos;s server-side fallback switched on, so a declined request is retried on its default substitute
          model). Spend is worked out from token counts at Anthropic&apos;s list prices as of {AI_PRICES.asOf}; if prices
          change, the cap is only as exact as that list.
        </p>
        <button type="submit">Save AI settings</button>
      </form>

      <h3>AI spend by category</h3>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>What it was for</th>
              <th className="num">Today (ET)</th>
              <th className="num">Last 7 days</th>
              <th className="num">All time</th>
              <th className="num">Failed requests</th>
            </tr>
          </thead>
          <tbody>
            {spend.length === 0 && (
              <tr>
                <td colSpan={5} className="muted">
                  No AI requests yet.
                </td>
              </tr>
            )}
            {spend.map((r) => (
              <tr key={r.purpose}>
                <td>{r.label}</td>
                <td className="num">
                  ${r.today.toFixed(2)} <span className="muted small">({r.todayRequests})</span>
                </td>
                <td className="num">
                  ${r.week.toFixed(2)} <span className="muted small">({r.weekRequests})</span>
                </td>
                <td className="num">
                  ${r.all.toFixed(2)} <span className="muted small">({r.allRequests})</span>
                </td>
                <td className="num">{r.failed}</td>
              </tr>
            ))}
            {spend.length > 0 && (
              <tr>
                <td>
                  <strong>Total</strong>
                </td>
                <td className="num">
                  <strong>${spend.reduce((a, r) => a + r.today, 0).toFixed(2)}</strong>
                </td>
                <td className="num">
                  <strong>${spend.reduce((a, r) => a + r.week, 0).toFixed(2)}</strong>
                </td>
                <td className="num">
                  <strong>${spend.reduce((a, r) => a + r.all, 0).toFixed(2)}</strong>
                </td>
                <td className="num">{spend.reduce((a, r) => a + r.failed, 0)}</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <p className="small muted">
        Request counts in brackets. Costs are worked out from token counts at Anthropic&apos;s list prices as of{" "}
        {AI_PRICES.asOf}. A failed request (refused, or no usable answer) is still paid for and counted.
      </p>

      <h2>Rules</h2>
      <div className="card small">
        <p style={{ marginTop: 0 }}>
          Rules version <span className="mono">{rulesVersion()}</span>.{" "}
          {RULES_FROZEN ? "Frozen." : "Not frozen yet: every call is a trial."} Rules live in the code, not on this page;
          each call records the version it was made under.
        </p>
        <ul style={{ margin: 0, paddingLeft: 18 }}>
          <li>
            Kalshi fee: {KALSHI_FEE_RULES.takerRate} x series multiplier x contracts x price x (1 - price), rounded as
            Kalshi documents for an ordinary account.{" "}
            {KALSHI_FEE_RULES.rateConfirmed ? (
              `Rate confirmed: ${KALSHI_FEE_RULES.rateSource}.`
            ) : (
              <strong>Rate not confirmed: {KALSHI_FEE_RULES.rateSource}.</strong>
            )}
          </li>
          <li>
            Polymarket US fee: the market&apos;s own coefficient x contracts x price x (1 - price);{" "}
            {POLYUS_FEE_RULES.rounding}.
          </li>
          <li>Paper fills: at the asks shown in the logged order book, whole contracts, never more than the depth shown.</li>
          <li>
            Cross-venue spread desk: a call needs at least {(GAP_RULES.minEdgePerContract * 100).toFixed(0)} cent a contract locked in
            after both venues&apos; fees; the fill logged on a call uses a ${GAP_RULES.referenceStake} reference stake.
          </li>
          <li>
            Data and forecasts desk: a call needs our estimate to beat the cost of a side, fee included, by at least{" "}
            {(DATA_RULES.minEdgePerContract * 100).toFixed(0)} cents a contract. No call is made on the day a figure is
            published or after it, or when the forecast source has not been read for {DATA_RULES.sourceMaxSilenceHours}{" "}
            hours. Inflation uses the Cleveland Fed nowcast and how far off it has been at the same distance from past
            releases; unemployment uses the percentiles the Chicago Fed publishes; GDP uses the Atlanta Fed&apos;s GDPNow
            and its published track record.
            {DATA_RULES.makeCalls.inflation && DATA_RULES.makeCalls.jobs ? null : (
              <>
                {" "}
                <strong>Inflation and jobs calls are stopped</strong> since December 15, 2026: both lost money betting
                against the market&apos;s price (inflation: 42 calls scored, 26% right, a Brier score of 0.142 against the
                market&apos;s 0.076). Their estimates are still worked out and logged; no new call is written until a replay
                shows them beating the market and the owner turns them back on. Calls already made stay in the book.
              </>
            )}
          </li>
          <li>
            Weather: daily high and low temperature markets. The forecast is the average of the National Weather Service
            forecast and the ensemble&apos;s middle value for the station; it is moved by the station&apos;s own average
            past miss (pulled toward zero while the station has few days on record), and the spread around it comes
            from every station&apos;s past misses. No estimate until the station has{" "}
            {WEATHER_RULES.estimate.minStationDays} days of its own and {WEATHER_RULES.estimate.minAllDays} station-days
            are on record; no call once the day has begun at the station, or more than {WEATHER_RULES.maxLeadHours} hours
            ahead. The Scoreboard shows a daily replay of the estimate against the market&apos;s prices.
            {WEATHER_RULES.makeCalls ? null : (
              <>
                {" "}
                <strong>Calls are stopped</strong> since December 14, 2026: calls made December 9 to 14 lost about 30% before
                fees, worse than the random pick, because the estimate&apos;s chances did not match what happened. Forecasts
                and readings are still logged while the estimate is rebuilt and tested against the market&apos;s prices.
              </>
            )}
          </li>
          <li>
            News reaction: headlines from {NEWS_FEEDS.length} public feeds are logged when first seen. A fresh one (the
            feed&apos;s own time within {NEWS_RULES.freshWithinMinutes} minutes of first seen) is paired with watched
            markets by text, then read by the AI against the market&apos;s rules. The desk does not guess a number from a
            headline: it moves the market&apos;s own price from just before the headline by a fixed step in the direction
            the reading gives. A call needs at least {(NEWS_RULES.minEdgePerContract * 100).toFixed(0)} cents a contract
            after fees and must be made within {NEWS_RULES.maxMinutesToCall} minutes of the headline being first seen;
            later readings are logged without a call.
          </li>
          <li>
            Online sentiment: logged only (Stocktwits, for BTC, ETH and SOL). No rule turns it into calls yet.
          </li>
          <li>
            Baselines: each day {BASE_RULES.sampleSize} watched markets closing within {BASE_RULES.maxDaysToClose} days,
            with a bid and an ask logged in the last {BASE_RULES.twoSidedWithinHours} hours, are drawn by a fixed hash.
            Two no-skill desks call each one at the market&apos;s own price: the likelier side, and the side against any
            long shot priced at {(BASE_RULES.longShotAt * 100).toFixed(0)} cents or less. The random pick is matched to
            our own calls instead: for each of our first calls with a fill (not the cross-venue spread desk), one market
            in the same category, with between {BASE_RULES.randomMatch.closeRatioLow} and{" "}
            {BASE_RULES.randomMatch.closeRatioHigh} times our call&apos;s time to close left, priced between{" "}
            {(BASE_RULES.randomBand[0] * 100).toFixed(0)} and {(BASE_RULES.randomBand[1] * 100).toFixed(0)} cents, with
            the market and the side picked by hash. No baseline call is made when its paper fill would average more
            than {(BASE_RULES.maxSlippage * 100).toFixed(0)} cents above the best price shown. They are scored but never
            take a place in the paper book.
          </li>
          <li>
            AI odds log, a test that makes no calls: up to {ODDS_RULES.perDay} new markets a day, one per event. The AI gives
            its own odds without being shown the price, and both are kept to be scored after the market closes. See{" "}
            <a href="/odds">AI odds</a>.
          </li>
          <li>
            Repeats: the same desk calling the same market the same way within {SCORING_RULES.repeatWindowHours} hours is
            counted but scored once.
          </li>
          <li>
            Judging a call: Brier score and log loss against the market&apos;s midpoint at the moment of the call; hit
            rate; calibration in {MEASURE_RULES.calibration.bins} equal bins; closing line value (
            {MEASURE_RULES.closingLine.what}); the earlier and later half of each desk&apos;s results; and a luck test (
            {MEASURE_RULES.luckTest.tries.toLocaleString("en-US")}{" "}
            tries of random sides on the same calls, where {MEASURE_RULES.luckTest.groups}, with a verdict only from{" "}
            {MEASURE_RULES.luckTest.minGroups} separate events up).
          </li>
          <li>
            Taking profit at {(MEASURE_RULES.takeProfit.at * 100).toFixed(0)} cents, a comparison only:{" "}
            {MEASURE_RULES.takeProfit.rule}; {MEASURE_RULES.takeProfit.onlyBelow}. It is compared{" "}
            {MEASURE_RULES.takeProfit.compare}, and is {MEASURE_RULES.takeProfit.use}.
          </li>
        </ul>
        {blockers.length > 0 && <p style={{ marginBottom: 0 }}>Before the rules can be frozen: {blockers.join(" ")}</p>}
      </div>

      <h2>Source health</h2>
      <HealthTable rows={health} />

      <h2>Recent errors and fallbacks</h2>
      {events.length === 0 ? (
        <div className="note muted">None logged.</div>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>When</th>
                <th>Source</th>
                <th>Kind</th>
                <th>What happened</th>
              </tr>
            </thead>
            <tbody>
              {events.map((e, i) => (
                <tr key={i}>
                  <td className="small">{fmtET(e.at)}</td>
                  <td className="small mono">{e.source}</td>
                  <td>
                    <span className={`chip ${e.kind === "error" ? "bad" : e.kind === "fallback" ? "warn" : ""}`}>{e.kind}</span>
                  </td>
                  <td className="small">{e.message}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
