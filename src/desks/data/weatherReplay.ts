import { q } from "@/lib/db";
import { num } from "@/lib/num";
import { marketProbYes } from "@/rules/scoring";
import { kalshiFeeTerms, polyusFeeTerms, type FeeTerms } from "@/rules/fees";
import { feeRows } from "@/desks/gap/scan";
import { chooseSide } from "@/desks/single";
import { weatherTermsFor, type WeatherMarket, type WeatherTerms } from "@/desks/data/weather";
import { WEATHER_RULES } from "@/desks/data/weatherRules";
import { blendMisses, estimateAt, firstVersionAt, loadWxHistory, nwsMisses, type Miss } from "@/desks/data/weatherModel";
import type { TempKind } from "@/sources/nws";
import type { Level, Snapshot } from "@/venues/types";

// The weather replay: before weather calls are turned back on, the estimate
// must beat the market's own prices on the days already logged.
//
// For every settled weather market, at a fixed number of hours before its day
// began, it takes the estimate as it would have stood then (forecasts first
// seen by then, readings logged by then), and the last price logged in the
// day before (a full book when one was read, else the list price). Nothing logged after that moment is used, apart from the
// market's result, which is only used to score.
//
// Scores, on the same views for every line:
// - the Brier score (average squared miss of the chance against what
//   happened; lower is better) of the market's mid price, the first version
//   of the estimate (as it ran Dec 9-14) and the second version;
// - the paper calls each version would have made under the desk's rules
//   (first view per market that qualifies), with the result after fees.
// The first version's line is a check on the replay itself: it should lose
// much as the live calls did.

const H = 3600_000;

export const REPLAY_RULES = {
  /** Views per market: this many hours before the day began at the station. */
  leadsHours: [24, 12],
  /**
   * The price used is the last one logged at most this long before the view:
   * a full order book when one was read, otherwise the venue's list price
   * (best bid and ask, logged whenever it changes).
   */
  priceWithinHours: 24,
} as const;

export interface CallScore {
  calls: number;
  won: number;
  staked: number;
  fees: number;
  pnl: number;
}

export interface WeatherReplay {
  ranAt: string;
  estimate: string;
  markets: number;
  views: number;
  /** Views with a two-sided order book and both versions' estimates. */
  scored: number;
  firstDay: string | null;
  lastDay: string | null;
  noBook: number;
  noEstimate: Record<string, number>;
  brier: { market: number | null; first: number | null; second: number | null };
  calls: { first: CallScore; second: CallScore };
  /** The second version beats the market's prices: lower Brier score and calls that made money after fees. */
  secondBeatsMarket: boolean;
}

interface SettledRow {
  venue: "kalshi" | "polyus";
  market_id: string;
  series_id: string | null;
  title: string;
  subtitle: string | null;
  rules_primary: string | null;
  raw: Record<string, unknown> | null;
  outcome: "yes" | "no";
}

interface BookRow {
  i: number;
  read_at: Date;
  source: "book" | "list";
  yes_bid_size: string | null;
  yes_ask_size: string | null;
  yes_bid: string | null;
  yes_ask: string | null;
  yes_bids: Level[] | null;
  yes_asks: Level[] | null;
}

const emptyScore = (): CallScore => ({ calls: 0, won: 0, staked: 0, fees: 0, pnl: 0 });
const round = (x: number, d = 4) => Math.round(x * 10 ** d) / 10 ** d;

export async function replayWeather(now: Date = new Date()): Promise<WeatherReplay> {
  const rows = await q<SettledRow>(
    `SELECT m.venue, m.market_id, v.series_id, v.title, v.subtitle, v.rules_primary, v.raw, r.outcome
     FROM markets m JOIN market_versions v ON v.id = m.latest_version_id
     JOIN LATERAL (SELECT outcome FROM resolutions r WHERE r.venue = m.venue AND r.market_id = m.market_id ORDER BY r.id DESC LIMIT 1) r ON true
     WHERE r.outcome IN ('yes','no')
       AND ((m.venue = 'kalshi' AND v.series_id ~ $1) OR (m.venue = 'polyus' AND m.market_id ~ $2))`,
    [WEATHER_RULES.kalshiSeries, WEATHER_RULES.polyusSlug],
  );
  const hist = await loadWxHistory(now);

  interface View { row: SettledRow; terms: WeatherTerms; dayStart: number; t: number }
  const views: View[] = [];
  const marketsSeen = new Set<string>();
  for (const row of rows) {
    const market: WeatherMarket = { venue: row.venue, marketId: row.market_id, seriesId: row.series_id, title: row.title, subtitle: row.subtitle, rulesPrimary: row.rules_primary, raw: row.raw ?? {} };
    const tr = weatherTermsFor(market);
    if (!tr || !tr.ok) continue;
    const d = hist.days.get(tr.terms.subject);
    if (!d) continue;
    marketsSeen.add(`${row.venue}|${row.market_id}`);
    for (const lead of REPLAY_RULES.leadsHours) {
      const t = d.dayStart - lead * H;
      if (t < now.getTime()) views.push({ row, terms: tr.terms, dayStart: d.dayStart, t });
    }
  }

  // The last price logged in the window before each view, in one query.
  const books = new Map<number, BookRow>();
  for (let i = 0; i < views.length; i += 2000) {
    const part = views.slice(i, i + 2000);
    const got = await q<BookRow>(
      `SELECT x.i, s.read_at, s.source, s.yes_bid, s.yes_ask, s.yes_bids, s.yes_asks, s.yes_bid_size, s.yes_ask_size
       FROM unnest($1::int[], $2::text[], $3::text[], $4::timestamptz[]) AS x(i, venue, market_id, t)
       JOIN LATERAL (
         SELECT read_at, source, yes_bid, yes_ask, yes_bids, yes_asks, yes_bid_size, yes_ask_size FROM price_snapshots p
         WHERE p.venue = x.venue AND p.market_id = x.market_id
           AND p.read_at <= x.t AND p.read_at > x.t - make_interval(hours => $5::int)
         ORDER BY p.read_at DESC, p.id DESC LIMIT 1
       ) s ON true`,
      [part.map((_, n) => i + n), part.map((v) => v.row.venue), part.map((v) => v.row.market_id), part.map((v) => new Date(v.t)), REPLAY_RULES.priceWithinHours],
    );
    for (const b of got) books.set(b.i, b);
  }

  // Fee terms as logged for each market.
  const fees = new Map<string, FeeTerms>();
  for (const venue of ["kalshi", "polyus"] as const) {
    const ids = [...new Set(views.filter((v) => v.row.venue === venue).map((v) => v.row.market_id))];
    const fr = await feeRows(venue, ids);
    for (const id of ids) {
      const r = fr.get(id);
      fees.set(
        `${venue}|${id}`,
        venue === "kalshi"
          ? kalshiFeeTerms({ feeType: r?.series_raw?.fee_type ?? r?.fee_schedule?.venueFeeType ?? null, multiplier: typeof r?.series_raw?.fee_multiplier === "number" ? r.series_raw.fee_multiplier : (r?.fee_schedule?.multiplier ?? null) })
          : polyusFeeTerms(r?.fee_schedule?.coefficient ?? null),
      );
    }
  }

  const missCache = new Map<string, Miss[]>();
  const missesFor = (kind: TempKind, leadHours: number, t: number) => {
    const k = `${kind}|${leadHours}|${t}`;
    if (!missCache.has(k)) missCache.set(k, blendMisses(hist, kind, leadHours, t));
    return missCache.get(k)!;
  };
  const nwsCache = new Map<string, number[]>();
  const nwsFor = (kind: TempKind, leadHours: number, t: number) => {
    const k = `${kind}|${leadHours}|${t}`;
    if (!nwsCache.has(k)) nwsCache.set(k, nwsMisses(hist, kind, leadHours, t));
    return nwsCache.get(k)!;
  };

  const out: WeatherReplay = {
    ranAt: now.toISOString(),
    estimate: WEATHER_RULES.estimate.version,
    markets: marketsSeen.size,
    views: views.length,
    scored: 0,
    firstDay: null,
    lastDay: null,
    noBook: 0,
    noEstimate: {},
    brier: { market: null, first: null, second: null },
    calls: { first: emptyScore(), second: emptyScore() },
    secondBeatsMarket: false,
  };
  const sq = { market: 0, first: 0, second: 0 };
  const called = { first: new Set<string>(), second: new Set<string>() };
  // Views in time order, so "first view that qualifies" means the earliest.
  const order = views.map((v, i) => ({ v, i })).sort((a, b) => a.v.t - b.v.t);
  for (const { v, i } of order) {
    const b = books.get(i);
    const mid = b ? marketProbYes(num(b.yes_bid), num(b.yes_ask)) : null;
    if (!b || mid === null) {
      out.noBook += 1;
      continue;
    }
    const day = { subject: v.terms.subject, station: v.terms.stationId, kind: v.terms.kind, dayStart: v.dayStart };
    const leadHours = Math.floor((v.dayStart - v.t) / H);
    const second = estimateAt(hist, day, v.terms.range, v.t, missesFor(v.terms.kind, leadHours, v.t));
    const first = firstVersionAt(hist, day, v.terms.range, v.t, nwsFor(v.terms.kind, leadHours, v.t));
    if (!second.ok || first === null) {
      const why = !second.ok ? second.why : "the first version had no estimate";
      out.noEstimate[why] = (out.noEstimate[why] ?? 0) + 1;
      continue;
    }
    const happened = v.row.outcome === "yes" ? 1 : 0;
    out.scored += 1;
    sq.market += (mid - happened) ** 2;
    sq.first += (first - happened) ** 2;
    sq.second += (second.p - happened) ** 2;
    const dayText = v.terms.day;
    if (!out.firstDay || dayText < out.firstDay) out.firstDay = dayText;
    if (!out.lastDay || dayText > out.lastDay) out.lastDay = dayText;

    // A list price shows only the best bid and ask, with the size there when the venue gives it.
    const level = (p: number | null, size: number | null): Level[] => (p !== null && size !== null && size > 0 ? [[p, size]] : []);
    const snap: Snapshot = {
      venue: v.row.venue, marketId: v.row.market_id, readAt: new Date(b.read_at), source: b.source,
      yesBid: num(b.yes_bid), yesAsk: num(b.yes_ask), noBid: null, noAsk: null, lastPrice: null,
      yesBidSize: num(b.yes_bid_size), yesAskSize: num(b.yes_ask_size),
      yesBids: b.yes_bids ?? level(num(b.yes_bid), num(b.yes_bid_size)),
      yesAsks: b.yes_asks ?? level(num(b.yes_ask), num(b.yes_ask_size)),
      volume: null, volume24h: null, openInterest: null, status: null,
    };
    const terms = fees.get(`${v.row.venue}|${v.row.market_id}`)!;
    const key = `${v.row.venue}|${v.row.market_id}`;
    for (const [name, p] of [["first", first], ["second", second.p]] as const) {
      if (called[name].has(key)) continue;
      const c = chooseSide(p, snap, terms, { minEdge: WEATHER_RULES.minEdgePerContract, stake: WEATHER_RULES.referenceStake });
      if (!c.ok) continue;
      called[name].add(key);
      const f = c.choice.fill;
      const won = c.choice.side === v.row.outcome;
      const s = out.calls[name];
      s.calls += 1;
      s.won += won ? 1 : 0;
      s.staked += f.cost;
      s.fees += f.fee;
      s.pnl += (won ? f.contracts : 0) - f.cost - f.fee;
    }
  }
  if (out.scored > 0) {
    out.brier = { market: round(sq.market / out.scored), first: round(sq.first / out.scored), second: round(sq.second / out.scored) };
  }
  for (const s of [out.calls.first, out.calls.second]) {
    s.staked = round(s.staked, 2);
    s.fees = round(s.fees, 2);
    s.pnl = round(s.pnl, 2);
  }
  out.secondBeatsMarket =
    out.brier.second !== null && out.brier.market !== null && out.brier.second < out.brier.market && out.calls.second.calls > 0 && out.calls.second.pnl > 0;
  return out;
}
