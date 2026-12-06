import { buildLedger } from "@/lib/ledger";
import { FEED_DEFAULTS, feedItems, renderRss } from "@/lib/feed";

// RSS feed of the calls and their results. Behind the same sign-in as every
// page (proxy.ts): a feed reader sends the site's username and password.
// Query: ?baselines=1 adds the comparison strategies, ?desk=news keeps one
// desk, ?results=0 leaves out result items.

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const url = new URL(req.url);
  const desk = url.searchParams.get("desk");
  const opts = {
    ...FEED_DEFAULTS,
    baselines: url.searchParams.get("baselines") === "1",
    results: url.searchParams.get("results") !== "0",
    desk: desk && /^[a-z.]{1,40}$/.test(desk) ? desk : null,
  };
  const ledger = await buildLedger();
  const items = feedItems(ledger.calls, opts, url.origin);
  const title = opts.desk ? `Predict calls: ${opts.desk}` : opts.baselines ? "Predict calls (with comparison strategies)" : "Predict calls";
  return new Response(renderRss(items, url.origin, title), {
    headers: { "Content-Type": "application/rss+xml; charset=utf-8", "Cache-Control": "no-store" },
  });
}
