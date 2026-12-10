import { RUN_SLACK_MS } from "@/lib/schedule";
import { q } from "@/lib/db";
import { saveForecast } from "@/lib/forecasts";
import { getJson } from "@/lib/http";
import { logLine } from "@/lib/log";
import { num } from "@/lib/num";
import { runJob, type JobContext, type JobResult } from "@/jobs/runner";
import { fetchDeribitOptions, impliedRange, type DeribitOption } from "@/sources/deribit";

// Options-implied odds for crypto price markets, logged beside the market's
// own price (no calls yet). Each Kalshi bitcoin or ether market is read from
// its own rules: the settlement index they name and the moment they settle,
// and its strike from the venue's structured fields. Deribit's options give
// the market-implied chance of that exact range at that moment.

export const OPTIONS_RULES = {
  everyMinutes: 60,
  /** Only markets settling within this many hours (the near expiries are the liquid ones). */
  maxHoursAhead: 72,
  maxMarkets: 400,
  series: { KXBTCD: "BTC", KXBTC: "BTC", KXETHD: "ETH", KXETH: "ETH" } as Record<string, "BTC" | "ETH">,
} as const;

interface Row {
  market_id: string;
  close_time: Date;
  rules_primary: string | null;
  strike_type: string | null;
  floor_strike: string | null;
  cap_strike: string | null;
  yes_bid: string | null;
  yes_ask: string | null;
  read_at: Date | null;
}

/** The settlement index the rules name, or null when it is not one this check knows. */
export function settlementIndex(rules: string | null): string | null {
  const r = rules ?? "";
  if (/CF Benchmarks'? Bitcoin Real-Time Index \(BRTI\)/i.test(r)) return "CF Benchmarks BRTI";
  if (/CF Benchmarks'? Ether(eum)? Real-Time Index/i.test(r)) return "CF Benchmarks ETHUSD_RTI";
  return null;
}

/** The market's range from Kalshi's structured strike fields. */
export function rangeOf(strikeType: string | null, floor: number | null, cap: number | null): { lo: number | null; hi: number | null } | null {
  if (strikeType === "greater" && floor !== null) return { lo: floor, hi: null };
  if (strikeType === "less" && cap !== null) return { lo: null, hi: cap };
  if (strikeType === "between" && floor !== null && cap !== null) return { lo: floor, hi: cap };
  return null;
}

export async function optionsJob(ctx: JobContext): Promise<JobResult> {
  const last = typeof ctx.state.lastRunAt === "number" ? ctx.state.lastRunAt : 0;
  if (Date.now() - last < OPTIONS_RULES.everyMinutes * 60_000 - RUN_SLACK_MS) return { outcome: "skipped", processed: 0, note: "read in the last hour" };
  await ctx.saveState({ lastRunAt: Date.now() });
  const opts = { deadline: ctx.deadline - 3000, onRetry: ctx.onRetry, retries: 1 };
  const books: Partial<Record<"BTC" | "ETH", DeribitOption[]>> = {};
  const errors: string[] = [];
  for (const c of ["BTC", "ETH"] as const) {
    try {
      books[c] = await fetchDeribitOptions(c, opts);
    } catch (e) {
      errors.push(`Deribit ${c}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  const prefixes = Object.keys(OPTIONS_RULES.series);
  const rows = await q<Row>(
    `SELECT m.market_id, v.close_time, v.rules_primary, v.raw->'market'->>'strike_type' AS strike_type,
       v.raw->'market'->>'floor_strike' AS floor_strike, v.raw->'market'->>'cap_strike' AS cap_strike,
       s.yes_bid, s.yes_ask, s.read_at
     FROM markets m JOIN market_versions v ON v.id = m.latest_version_id
     LEFT JOIN LATERAL (SELECT yes_bid, yes_ask, read_at FROM price_snapshots s
       WHERE s.venue = 'kalshi' AND s.market_id = m.market_id ORDER BY read_at DESC LIMIT 1) s ON true
     WHERE m.venue = 'kalshi' AND NOT m.resolved AND split_part(m.market_id, '-', 1) = ANY($1)
       AND v.close_time > now() AND v.close_time < now() + make_interval(hours => $2)
     ORDER BY v.close_time LIMIT $3`,
    [prefixes, OPTIONS_RULES.maxHoursAhead, OPTIONS_RULES.maxMarkets],
  );
  const now = Date.now();
  let logged = 0;
  const skipped: Record<string, number> = {};
  const skip = (why: string) => (skipped[why] = (skipped[why] ?? 0) + 1);
  const gaps: { id: string; implied: number; mid: number; priceAgeMin: number | null; forward: number }[] = [];
  for (const r of rows) {
    const coin = OPTIONS_RULES.series[r.market_id.split("-")[0]!]!;
    const book = books[coin];
    if (!book) {
      skip("no Deribit options read");
      continue;
    }
    const index = settlementIndex(r.rules_primary);
    if (!index) {
      skip("the rules name a settlement index this check does not know");
      continue;
    }
    const range = rangeOf(r.strike_type, num(r.floor_strike), num(r.cap_strike));
    if (!range) {
      skip("the strike is not in a form this check reads");
      continue;
    }
    const at = new Date(r.close_time).getTime();
    const imp = impliedRange(book, range.lo, range.hi, at, now);
    if (!imp) {
      skip("no Deribit expiry covers the settlement time");
      continue;
    }
    const bid = num(r.yes_bid);
    const ask = num(r.yes_ask);
    const mid = bid !== null && ask !== null && bid > 0 && ask < 1 ? (bid + ask) / 2 : null;
    await saveForecast({
      source: "deribit.implied",
      subject: `kalshi:${r.market_id}`,
      value: Math.round(imp.p * 1e4) / 1e4,
      unit: "options-implied chance of YES",
      detail: {
        index, range, settlesAt: new Date(at).toISOString(), iv: Math.round(imp.iv * 1e4) / 1e4, forward: Math.round(imp.forward * 100) / 100,
        years: Math.round(imp.years * 1e6) / 1e6, expiries: imp.expiries, marketMid: mid, marketReadAt: r.read_at,
        basis: "Deribit options settle on Deribit's own index at 08:00 UTC; the market settles on the index its rules name",
      },
      url: "https://www.deribit.com/options/" + coin,
      sourceTime: null,
    });
    logged += 1;
    if (mid !== null) {
      gaps.push({
        id: r.market_id,
        implied: Math.round(imp.p * 1000) / 1000,
        mid: Math.round(mid * 1000) / 1000,
        priceAgeMin: r.read_at ? Math.round((now - new Date(r.read_at).getTime()) / 60_000) : null,
        forward: Math.round(imp.forward),
      });
    }
  }
  // Alpaca options: first find out which underlyings its chain covers (index or ETF), so the stock-index odds can be built on what is there.
  const alpaca: Record<string, number | string> = {};
  if (process.env.ALPACA_API_KEY_ID?.trim() && process.env.ALPACA_API_SECRET_KEY?.trim()) {
    for (const sym of ["SPX", "NDX", "SPY", "QQQ"]) {
      try {
        const j = await getJson<{ snapshots?: Record<string, unknown> }>(
          `https://data.alpaca.markets/v1beta1/options/snapshots/${sym}?limit=5`,
          { ...opts, headers: { "APCA-API-KEY-ID": process.env.ALPACA_API_KEY_ID.trim(), "APCA-API-SECRET-KEY": process.env.ALPACA_API_SECRET_KEY.trim() } },
        );
        alpaca[sym] = Object.keys(j.snapshots ?? {}).length;
      } catch (e) {
        alpaca[sym] = e instanceof Error ? e.message.slice(0, 160) : String(e);
      }
    }
    logLine({ alpacaOptionsCoverage: alpaca });
  }
  const widest = gaps.sort((a, b) => Math.abs(b.implied - b.mid) - Math.abs(a.implied - a.mid)).slice(0, 5);
  logLine({ optionsImplied: { markets: rows.length, logged, widest } });
  const detail = { markets: rows.length, logged, skipped, errors: errors.length, sampleErrors: errors, widestDifferences: widest };
  return {
    outcome: "done",
    processed: logged,
    note: `${logged} of ${rows.length} crypto market(s) logged with Deribit-implied odds`,
    health: [logged === 0 && errors.length ? { source: "options.deribit", ok: false, error: errors.join(" | "), detail } : { source: "options.deribit", ok: true, detail }],
  };
}

export const runOptions = () => runJob("options.implied", ["options.deribit"], optionsJob);
