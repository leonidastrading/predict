import { NextResponse, type NextRequest } from "next/server";
import { checkCronAuth } from "@/lib/auth";
import { errorText } from "@/lib/health";
import { profileOnce } from "@/lib/profileOnce";
import { watched } from "@/lib/strain";
import { runBaselines } from "@/jobs/base";
import { runBooks, runWatchlist } from "@/jobs/books";
import { runKalshiCatalogue, runPolyCatalogue } from "@/jobs/catalogue";
import { runData } from "@/jobs/data";
import { runGapScan, runPairs } from "@/jobs/gap";
import { runNews } from "@/jobs/news";
import { runProbe } from "@/jobs/probe";
import { runFees } from "@/jobs/fees";
import { runOfficial } from "@/jobs/official";
import { runOptions } from "@/jobs/options";
import { runCrowds } from "@/jobs/crowds";
import { runPolyIntl } from "@/jobs/polyintl";
import { runKeyed } from "@/jobs/keyed";
import { runResolutions } from "@/jobs/resolutions";
import type { JobRunSummary } from "@/jobs/runner";
import { runWeather } from "@/jobs/weather";
import { runWeatherReplay } from "@/jobs/weatherReplay";
import { runBookSummary } from "@/jobs/bookSummary";
import { runOdds } from "@/jobs/odds";

export const dynamic = "force-dynamic";
// A ceiling, not a target: data jobs budget 40 to 60 seconds, the AI jobs 150 to 230.
export const maxDuration = 300;

const JOBS: Record<string, () => Promise<JobRunSummary>> = {
  "kalshi-catalogue": runKalshiCatalogue,
  "polyus-catalogue": runPolyCatalogue,
  books: runBooks,
  watchlist: runWatchlist,
  resolutions: runResolutions,
  pairs: runPairs,
  "gap-scan": runGapScan,
  data: runData,
  baselines: runBaselines,
  weather: runWeather,
  "weather-replay": runWeatherReplay,
  "book-summary": runBookSummary,
  odds: runOdds,
  news: runNews,
  probe: runProbe,
  fees: runFees,
  official: runOfficial,
  options: runOptions,
  crowds: runCrowds,
  polyintl: runPolyIntl,
  keyed: runKeyed,
};

export async function GET(req: NextRequest, ctx: { params: Promise<{ job: string }> }) {
  if (!checkCronAuth(req.headers.get("authorization"), process.env.CRON_SECRET)) {
    return NextResponse.json({ error: "not authorised" }, { status: 401 });
  }
  const { job } = await ctx.params;
  const fn = JOBS[job];
  if (!fn) return NextResponse.json({ error: "unknown job" }, { status: 404 });
  try {
    profileOnce();
    const result = await watched(job, fn);
    // One summary line per run in the platform logs (counts and errors only;
    // nothing here ever contains a key). Source Health holds the same facts.
    const line = JSON.stringify({ cron: job, result });
    const anyFailing = result.outcome === "failed" || (result.health ?? []).some((h) => !h.ok);
    if (anyFailing) console.error(line);
    else console.log(line);
    return NextResponse.json(result);
  } catch (e) {
    // The job could not even start or record its run (for example the database
    // is unreachable). Say so loudly; a silent failure is a bug.
    console.error(JSON.stringify({ cron: job, crashed: errorText(e) }));
    return NextResponse.json({ error: "job crashed; see logs" }, { status: 500 });
  }
}
