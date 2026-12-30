import { loadState, runJob, type JobContext, type JobResult } from "@/jobs/runner";
import { replayWeather, type WeatherReplay } from "@/desks/data/weatherReplay";

// Once a day, at a quieter half past the hour (it looks up about 19,000 old prices, and only a new
// day's readings change the answer): replays the weather estimate on every settled weather market already logged, scores it against the market's own prices, and keeps the
// latest result for the Scoreboard. It writes no call.

export const WEATHER_REPLAY_JOB = "weather.replay";

export async function weatherReplayJob(ctx: JobContext): Promise<JobResult> {
  const r = await replayWeather();
  await ctx.saveState({ last: r });
  console.log(JSON.stringify({ weatherReplay: r }));
  return {
    outcome: "done",
    processed: r.scored,
    note:
      `${r.markets} settled market(s), ${r.scored} of ${r.views} view(s) scored; Brier: market ${r.brier.market ?? "none"}, first version ${r.brier.first ?? "none"}, second version ${r.brier.second ?? "none"}; ` +
      `would-be calls: first ${r.calls.first.calls} (${r.calls.first.pnl} after fees), second ${r.calls.second.calls} (${r.calls.second.pnl} after fees)`,
    health: [{ source: "weather.replay", ok: true, detail: { secondBeatsMarket: r.secondBeatsMarket, noBook: r.noBook, noEstimate: r.noEstimate } }],
  };
}

export async function latestWeatherReplay(): Promise<WeatherReplay | null> {
  const s = await loadState(WEATHER_REPLAY_JOB);
  return (s.last as WeatherReplay | undefined) ?? null;
}

export const runWeatherReplay = () => runJob(WEATHER_REPLAY_JOB, ["weather.replay"], weatherReplayJob, 200_000);
