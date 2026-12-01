import { NextResponse, type NextRequest } from "next/server";
import { checkCronAuth } from "@/lib/auth";
import { errorText } from "@/lib/health";
import { runBooks, runWatchlist } from "@/jobs/books";
import { runKalshiCatalogue, runPolyCatalogue } from "@/jobs/catalogue";
import { runResolutions } from "@/jobs/resolutions";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const JOBS: Record<string, () => Promise<unknown>> = {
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
    console.log(JSON.stringify({ cron: job, result }));
    return NextResponse.json(result);
  } catch (e) {
    // The job could not even start or record its run (for example the database
    // is unreachable). Say so loudly; a silent failure is a bug.
    console.error(JSON.stringify({ cron: job, crashed: errorText(e) }));
    return NextResponse.json({ error: "job crashed; see logs" }, { status: 500 });
  }
}
