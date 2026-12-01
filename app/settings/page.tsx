import { revalidatePath } from "next/cache";
import { CATEGORIES } from "@/lib/categories";
import { healthView, recentEvents, reportFailure, reportOk } from "@/lib/health";
import { getSettings, setSetting } from "@/lib/settings";
import { fmtET } from "@/lib/time";
import { HealthTable } from "@/components/HealthPanel";
import { pickWatchlist } from "@/jobs/books";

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

async function saveAi(form: FormData) {
  "use server";
  const cap = Number(form.get("dailyCapUsd"));
  if (!Number.isFinite(cap) || cap < 0 || cap > 1000) throw new Error("Daily cap must be between 0 and 1000 dollars");
  const cur = await getSettings();
  await setSetting("ai", { ...cur.ai, dailyCapUsd: cap }, "changed on the Settings page");
  revalidatePath("/settings");
}

export default async function SettingsPage() {
  const [s, health, events] = await Promise.all([getSettings(), healthView(), recentEvents(40)]);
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

      <h2>AI research</h2>
      <form action={saveAi} className="card">
        <label>
          Daily spend cap (US dollars). Research that reaches it waits for the reset at midnight ET; it is never dropped.
          <input name="dailyCapUsd" type="number" step="0.5" defaultValue={s.ai.dailyCapUsd} />
        </label>
        <p className="small muted">
          Models: {s.ai.triageModel} for first-pass triage, {s.ai.finalModel} for the final call. AI calls start in step
          3.
        </p>
        <button type="submit">Save AI settings</button>
      </form>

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
