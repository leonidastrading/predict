import { NextResponse, type NextRequest } from "next/server";
import { checkCronAuth } from "@/lib/auth";
import { errorText } from "@/lib/health";
import { runBooks, runWatchlist } from "@/jobs/books";
import { runKalshiCatalogue, runPolyCatalogue } from "@/jobs/catalogue";
import { runResolutions } from "@/jobs/resolutions";
import type { JobRunSummary } from "@/jobs/runner";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const JOBS: Record<string, () => Promise<JobRunSummary>> = {
  "kalshi-catalogue": runKalshiCatalogue,
  "polyus-catalogue": runPolyCatalogue,
  books: runBooks,
  watchlist: runWatchlist,
  resolutions: runResolutions,
};

export async function GET(req: NextRequest, ctx: { params: Promise<{ job: string }> }) {
  if (!checkCronAuth(req.headers.get("authorization"), process.env.CRON_SECRET)) {
    return NextResponse.json({ error: "not authorised" }, { status: 401 });
  }
  const { job } = await ctx.params;
  const fn = JOBS[job];
  if (!fn) return NextResponse.json({ error: "unknown job" }, { status: 404 });
  try {
    const result = await fn();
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
