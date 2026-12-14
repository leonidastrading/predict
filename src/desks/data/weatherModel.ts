import { q } from "@/lib/db";
import { probFromTrackRecord, type Range } from "@/desks/data/model";
import { ensembleProb } from "@/sources/openmeteo";
import { WEATHER_RULES } from "@/desks/data/weatherRules";
import type { TempKind } from "@/sources/nws";

// The weather estimate, second version (adopted 2026-12-14 at the owner's word).
//
// The first version averaged two chances: one from the Weather Service
// forecast and the misses of all stations together, and one from the raw
// ensemble (the share of its 51 runs landing in the range). The raw runs are
// bunched far too tightly and can sit several degrees off at an airport, so
// that half was often near-certain about the wrong range.
//
// This version uses the ensemble only through its middle value:
//   1. The forecast is the average of the Weather Service forecast and the
//      ensemble's mean, each as it stood at the moment.
//   2. Each station's own lean is measured from its own past misses of that
//      forecast, pulled toward zero while it has few days on record.
//   3. How wide the misses run is measured on all stations' misses with each
//      station's own lean taken out.
// Every input is taken as it stood at the moment of the estimate; a reading
// counts only once it had been logged by then. So the same code serves the
// live desk and the replay without hindsight.

export interface Seen {
  value: number;
  seenAt: number;
}

export interface DayRecord {
  subject: string;
  station: string;
  kind: TempKind;
  day: string;
  /** Local midnight at the station, as logged with the forecast. */
  dayStart: number;
  actual: Seen | null;
}

export interface EnsembleSeen extends Seen {
  members: number[];
}

export interface WxHistory {
  days: Map<string, DayRecord>;
  /** Forecast rows in the order first seen. */
  nws: Map<string, Seen[]>;
  ens: Map<string, EnsembleSeen[]>;
}

/** The last row first seen at or before `t`. */
export function asOf<T extends Seen>(rows: T[] | undefined, t: number): T | null {
  if (!rows) return null;
  let out: T | null = null;
  for (const r of rows) {
    if (r.seenAt <= t) out = r;
    else break;
  }
  return out;
}

const parseSubject = (subject: string): { kind: TempKind; station: string; day: string } | null => {
  const m = /^wx\.(tmax|tmin):([A-Z0-9]+):(\d{4}-\d{2}-\d{2})$/.exec(subject);
  return m ? { kind: m[1] as TempKind, station: m[2]!, day: m[3]! } : null;
};

/** Every weather forecast and reading logged up to `upTo` (first-seen times). */
export async function loadWxHistory(upTo: Date): Promise<WxHistory> {
  const f = await q<{ source: string; subject: string; value: string | null; detail: Record<string, unknown>; first_seen_at: Date }>(
    `SELECT source, subject, value, detail, first_seen_at FROM forecasts
     WHERE source IN ('nws.grid','openmeteo.ensemble') AND subject LIKE 'wx.%' AND first_seen_at <= $1
     ORDER BY first_seen_at, id`,
    [upTo],
  );
  const a = await q<{ subject: string; value: string; first_seen_at: Date }>(
    `SELECT subject, value, first_seen_at FROM actuals
     WHERE source = 'nws.cli' AND subject LIKE 'wx.%' AND first_seen_at <= $1
     ORDER BY first_seen_at, id`,
    [upTo],
  );
  const h: WxHistory = { days: new Map(), nws: new Map(), ens: new Map() };
  for (const r of f) {
    if (r.value === null) continue;
    const seenAt = new Date(r.first_seen_at).getTime();
    if (r.source === "nws.grid") {
      const s = parseSubject(r.subject);
      const ds = typeof r.detail?.dayStart === "string" ? Date.parse(r.detail.dayStart) : NaN;
      if (!s || !Number.isFinite(ds)) continue;
      if (!h.days.has(r.subject)) h.days.set(r.subject, { subject: r.subject, ...s, dayStart: ds, actual: null });
      const list = h.nws.get(r.subject) ?? [];
      list.push({ value: Number(r.value), seenAt });
      h.nws.set(r.subject, list);
    } else {
      const members = Array.isArray(r.detail?.members) ? (r.detail.members as unknown[]).filter((x): x is number => typeof x === "number") : [];
      const list = h.ens.get(r.subject) ?? [];
      list.push({ value: Number(r.value), seenAt, members });
      h.ens.set(r.subject, list);
    }
  }
  for (const r of a) {
    const d = h.days.get(r.subject);
    // The first logged reading counts; a later correction is not used.
    if (d && !d.actual) d.actual = { value: Number(r.value), seenAt: new Date(r.first_seen_at).getTime() };
  }
  return h;
}

/** The blended forecast for a station-day as it stood at `t`: Weather Service and ensemble mean, averaged. */
export function blendAt(h: WxHistory, subject: string, t: number): { value: number; nws: number; ensMean: number; ens: EnsembleSeen } | null {
  const n = asOf(h.nws.get(subject), t);
  const e = asOf(h.ens.get(subject), t);
  if (!n || !e || e.members.length < WEATHER_RULES.minEnsembleMembers) return null;
  return { value: (n.value + e.value) / 2, nws: n.value, ensMean: e.value, ens: e };
}

export interface Miss {
  station: string;
  err: number;
}

/**
 * Past misses of the blended forecast, for one kind of reading, at the same
 * whole number of hours before the day began: reading minus forecast. Only
 * readings logged by `at` count, and only forecasts first seen by the lead.
 */
export function blendMisses(h: WxHistory, kind: TempKind, leadHours: number, at: number): Miss[] {
  const out: Miss[] = [];
  for (const d of h.days.values()) {
    if (d.kind !== kind || !d.actual || d.actual.seenAt > at) continue;
    const f = blendAt(h, d.subject, d.dayStart - leadHours * 3600_000);
    if (!f) continue;
    out.push({ station: d.station, err: Math.round((d.actual.value - f.value) * 10) / 10 });
  }
  return out;
}

/** A station's lean: its average miss, pulled toward zero while it has few days on record. */
export function stationLean(misses: Miss[]): Map<string, { lean: number; n: number }> {
  const sum = new Map<string, { s: number; n: number }>();
  for (const m of misses) {
    const x = sum.get(m.station) ?? { s: 0, n: 0 };
    x.s += m.err;
    x.n += 1;
    sum.set(m.station, x);
  }
  const out = new Map<string, { lean: number; n: number }>();
  for (const [k, { s, n }] of sum) out.set(k, { lean: s / (n + WEATHER_RULES.estimate.leanPriorDays), n });
  return out;
}

export type Estimate =
  | {
      ok: true;
      p: number;
      forecast: number;
      nws: number;
      ensMean: number;
      /** When the ensemble reading used was first logged (milliseconds). */
      ensSeenAt: number;
      lean: number;
      stationDays: number;
      allDays: number;
      hits: number;
    }
  | { ok: false; why: string };

/** The chance the reading lands in `range`, as the estimate stood at `t` (milliseconds). */
export function estimateAt(h: WxHistory, d: Pick<DayRecord, "subject" | "station" | "kind" | "dayStart">, range: Range, t: number, misses?: Miss[]): Estimate {
  const f = blendAt(h, d.subject, t);
  if (!f) return { ok: false, why: "no Weather Service and ensemble forecast for this day yet" };
  const leadHours = Math.floor((d.dayStart - t) / 3600_000);
  const all = misses ?? blendMisses(h, d.kind, leadHours, t);
  if (all.length < WEATHER_RULES.estimate.minAllDays) {
    return { ok: false, why: `still building the forecast's track record (${WEATHER_RULES.estimate.minAllDays} station-days needed)` };
  }
  const leans = stationLean(all);
  const own = leans.get(d.station);
  if (!own || own.n < WEATHER_RULES.estimate.minStationDays) {
    return { ok: false, why: `still building this station's own record (${WEATHER_RULES.estimate.minStationDays} days needed)` };
  }
  // The spread: every station's misses with its own lean taken out.
  const residuals = all.map((m) => m.err - (leans.get(m.station)?.lean ?? 0));
  const r = probFromTrackRecord(f.value + own.lean, residuals, range, WEATHER_RULES.step);
  return { ok: true, p: r.p, forecast: f.value, nws: f.nws, ensMean: f.ensMean, ensSeenAt: f.ens.seenAt, lean: own.lean, stationDays: own.n, allDays: all.length, hits: r.hits };
}

/**
 * The first version, kept only so the replay can show what it would have
 * said: Weather Service misses of all stations together, averaged with the raw
 * share of ensemble runs in the range.
 */
/** The first version's misses: Weather Service forecast only, all stations together. */
export function nwsMisses(h: WxHistory, kind: TempKind, leadHours: number, at: number): number[] {
  const errs: number[] = [];
  for (const x of h.days.values()) {
    if (x.kind !== kind || !x.actual || x.actual.seenAt > at) continue;
    const f = asOf(h.nws.get(x.subject), x.dayStart - leadHours * 3600_000);
    if (f) errs.push(Math.round((x.actual.value - f.value) * 10) / 10);
  }
  return errs;
}

export function firstVersionAt(h: WxHistory, d: Pick<DayRecord, "subject" | "kind" | "dayStart">, range: Range, t: number, misses?: number[]): number | null {
  const n = asOf(h.nws.get(d.subject), t);
  if (!n) return null;
  const errs = misses ?? nwsMisses(h, d.kind, Math.floor((d.dayStart - t) / 3600_000), t);
  if (errs.length < WEATHER_RULES.minHistory) return null;
  const nwsP = probFromTrackRecord(n.value, errs, range, WEATHER_RULES.step).p;
  const e = asOf(h.ens.get(d.subject), t);
  const ens = e && e.members.length >= WEATHER_RULES.minEnsembleMembers ? ensembleProb(e.members, range).p : null;
  return ens === null ? nwsP : (nwsP + ens) / 2;
}
