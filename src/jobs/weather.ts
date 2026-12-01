import { runJob, type HealthReport, type JobContext, type JobResult } from "@/jobs/runner";
import { keepFeeChangesFresh } from "@/desks/gap/scan";
import { loadWeatherMarkets, readWeather, scanWeather, type WeatherState } from "@/desks/data/weather";

// The weather job: read each station's forecast and any new climate reports
// (logging both), then look at the temperature markets and make the calls the
// rules allow. Until the forecast's track record is long enough it only logs.

export const WEATHER_BUDGET_MS = 60_000;

interface State {
  stations?: WeatherState;
  feeChangesAt?: number;
}

export async function weatherJob(ctx: JobContext): Promise<JobResult> {
  const state = ctx.state as State;
  state.stations ??= {};
  const opts = { deadline: ctx.deadline - 3000, onRetry: ctx.onRetry };
  const health: HealthReport[] = [];

  const entries = await loadWeatherMarkets();
  const stationIds = [...new Set(entries.filter((e) => e.terms).map((e) => e.terms!.stationId))].sort();
  // Reading leaves time for the scan; stations that do not fit are first in line next run.
  const reads = await readWeather(state.stations, stationIds, opts, () => ctx.hasTime(25_000));
  await ctx.saveState(state as Record<string, unknown>);
  const readDetail = {
    stations: reads.stations,
    forecastsRead: reads.forecastsRead,
    newOrChanged: reads.forecastsNew,
    ensembleDaysRead: reads.ensembleRead,
    ensembleNewOrChanged: reads.ensembleNew,
    climateReportsRead: reads.reportsRead,
    newReadings: reads.readingsNew,
    errors: reads.errors.length,
    sampleErrors: reads.errors.slice(0, 3),
  };
  // Failing when nothing could be read at all; isolated misses are listed.
  const nothingRead = reads.errors.length > 0 && reads.forecastsRead === 0 && reads.reportsRead === 0;
  health.push(nothingRead ? { source: "data.nws", ok: false, error: reads.errors.slice(0, 3).join(" | "), detail: readDetail } : { source: "data.nws", ok: true, detail: readDetail });

  const feeProblem = await keepFeeChangesFresh(state, opts);
  const scan = await scanWeather(entries, state.stations, opts, () => ctx.hasTime(6000));
  await ctx.saveState(state as Record<string, unknown>);
  if (feeProblem) scan.errors.push(feeProblem);
  health.push({
    source: "data.weather",
    ok: true,
    detail: {
      marketsRead: scan.markets,
      termsNotRead: scan.skippedTerms,
      stationDaysOnRecord: scan.trackRecord,
      withAnEstimate: scan.estimated,
      orderBooksRead: scan.looked,
      callsWritten: scan.calls,
      repeats: scan.repeats,
      noCallBecause: scan.noCall,
      errors: scan.errors.length,
      sampleErrors: scan.errors.slice(0, 3),
    },
  });
  return {
    outcome: "done",
    processed: scan.calls,
    note:
      `${reads.stations} station(s): ${reads.forecastsRead} forecast value(s) read (${reads.forecastsNew} new or changed), ${reads.reportsRead} climate report(s) read (${reads.readingsNew} new reading(s))` +
      `${reads.errors.length ? `, ${reads.errors.length} read error(s)` : ""}; ${scan.markets} market(s) read, track record ${scan.trackRecord.tmax} high and ${scan.trackRecord.tmin} low station-day(s), ` +
      `${scan.estimated} with an estimate, ${scan.calls} call(s) written`,
    health,
  };
}

export const runWeather = () => runJob("data.weather", ["data.nws", "data.weather"], weatherJob, WEATHER_BUDGET_MS);
