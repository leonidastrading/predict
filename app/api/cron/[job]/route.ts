import { NextResponse, type NextRequest } from "next/server";
import { checkCronAuth } from "@/lib/auth";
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
  const result = await fn();
  return NextResponse.json(result);
}
