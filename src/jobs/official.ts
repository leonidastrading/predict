import { saveActual, saveForecast } from "@/lib/forecasts";
import { etDay } from "@/lib/time";
import { runJob, type JobContext, type JobResult } from "@/jobs/runner";
import { readOfficial } from "@/sources/official";
import { APPLE_CHARTS, GOOGLE_TRENDS_RSS, fetchAppleChart, fetchTrends } from "@/sources/attention";

// Official data, read straight from the source every few hours and logged
// with the moment it was first seen (write-on-change). No calls come from
// these yet: they are the settlement sources and inputs for markets on rates,
// mortgages, global temperature, earthquakes and hurricanes.

export const OFFICIAL_EVERY_HOURS = 6;

export async function officialJob(ctx: JobContext): Promise<JobResult> {
  const last = typeof ctx.state.lastRunAt === "string" ? Date.parse(ctx.state.lastRunAt) : 0;
  if (Date.now() - last < OFFICIAL_EVERY_HOURS * 3600_000) return { outcome: "skipped", processed: 0, note: "read in the last 6 hours" };
  const { readings, errors } = await readOfficial({ deadline: ctx.deadline - 3000, onRetry: ctx.onRetry, retries: 1 }, etDay());
  let fresh = 0;
  for (const r of readings) {
    const s = await saveActual({
      source: r.source,
      subject: r.subject,
      value: r.value,
      unit: r.unit,
      detail: { ...r.detail, day: r.day },
      url: r.url,
      sourceTime: new Date(`${r.day}T12:00:00Z`),
    });
    if (s.isNew) fresh += 1;
  }
  // Attention (logged only): Apple's App Store charts and Google's trending searches.
  const day = etDay();
  for (const which of ["top-free", "top-paid"] as const) {
    try {
      const c = await fetchAppleChart(which, { deadline: ctx.deadline - 3000, retries: 1 });
      if (c.entries.length === 0) continue;
      const s = await saveForecast({
        source: "apple.charts",
        subject: `${which}:${day}`,
        value: c.entries.length,
        unit: "apps on the US chart",
        detail: { updated: c.updated, entries: c.entries },
        url: APPLE_CHARTS[which],
        sourceTime: c.updated ? new Date(c.updated) : null,
      });
      readings.push({ source: "apple.charts", subject: `${which}:${day}`, value: c.entries.length, unit: "", day, detail: {}, url: "" });
      if (s.isNew) fresh += 1;
    } catch (e) {
      errors.push(`Apple ${which} chart: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  try {
    const t = await fetchTrends({ deadline: ctx.deadline - 3000, retries: 1 });
    const s = await saveForecast({
      source: "google.trends",
      subject: `trending:${day}`,
      value: t.length,
      unit: "trending searches in the US feed",
      detail: { trends: t },
      url: GOOGLE_TRENDS_RSS,
      sourceTime: null,
    });
    readings.push({ source: "google.trends", subject: `trending:${day}`, value: t.length, unit: "", day, detail: {}, url: "" });
    if (s.isNew) fresh += 1;
  } catch (e) {
    errors.push(`Google Trends: ${e instanceof Error ? e.message : String(e)}`);
  }
  await ctx.saveState({ lastRunAt: new Date().toISOString() });
  const bySource: Record<string, number> = {};
  for (const r of readings) bySource[r.source] = (bySource[r.source] ?? 0) + 1;
  const detail = { readings: readings.length, newOrChanged: fresh, bySource, errors: errors.length, sampleErrors: errors.slice(0, 4) };
  return {
    outcome: "done",
    processed: readings.length,
    note: `${readings.length} reading(s) from ${Object.keys(bySource).length} source(s), ${fresh} new or changed${errors.length ? `; ${errors.length} source(s) failed` : ""}`,
    health: [readings.length === 0 ? { source: "data.official", ok: false, error: errors.join(" | ") || "nothing read", detail } : { source: "data.official", ok: errors.length === 0, error: errors.length ? errors.join(" | ") : undefined, detail }],
  };
}

export const runOfficial = () => runJob("data.official", ["data.official"], officialJob);
