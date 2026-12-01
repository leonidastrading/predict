// Cleveland Fed Inflation Nowcasting: a public, read-only data source.
// Checked against the live page and files on 2026-12-01.
//   Page:  https://www.clevelandfed.org/indicators-and-data/inflation-nowcasting
//   Files: the page's charts load these (named in its data-config attributes)
//     /-/media/files/webcharts/inflationnowcasting/nowcast_month.json  month over month
//     /-/media/files/webcharts/inflationnowcasting/nowcast_year.json   year over year
// Each file is a list of charts, one per reference month ("subcaption":
// "2026-11"). A chart has day labels ("11/30"; entries marked "vline" are
// release-day markers and carry no data point) and one series per measure:
// the daily nowcast, and the published figure placed on its release day.

import { getJson, type GetOptions } from "@/lib/http";

export const CLEVELAND_PAGE = "https://www.clevelandfed.org/indicators-and-data/inflation-nowcasting";
const BASE = "https://www.clevelandfed.org/-/media/files/webcharts/inflationnowcasting";
export const CLEVELAND_FILES = {
  mom: `${BASE}/nowcast_month.json?sc_lang=en`,
  yoy: `${BASE}/nowcast_year.json?sc_lang=en`,
} as const;
export type Change = keyof typeof CLEVELAND_FILES;

export const MEASURES = ["cpi", "corecpi", "pce", "corepce"] as const;
export type Measure = (typeof MEASURES)[number];

/** Series names exactly as the files give them. */
const NOWCAST_SERIES: Record<string, Measure> = {
  "CPI Inflation": "cpi",
  "Core CPI Inflation": "corecpi",
  "PCE Inflation": "pce",
  "Core PCE Inflation": "corepce",
};
const ACTUAL_SERIES: Record<string, Measure> = {
  "Actual CPI Inflation": "cpi",
  "Actual Core CPI Inflation": "corecpi",
  "Actual PCE Inflation": "pce",
  "Actual Core PCE Inflation": "corepce",
};

export interface DayValue {
  /** YYYY-MM-DD */
  day: string;
  value: number;
}

export interface NowcastMonth {
  /** Reference month, "2026-11". */
  month: string;
  /** The file's own "last updated" note for this chart, as given. */
  updated: string | null;
  /** The nowcast day by day, oldest first. */
  nowcast: Record<Measure, DayValue[]>;
  /** The published figure and the day it was published, once it is out. */
  actual: Record<Measure, DayValue | null>;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** Whole days from `from` to `to` (YYYY-MM-DD), negative when `to` is earlier. */
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

export function addDays(day: string, n: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
}

interface RawChart {
  chart?: { subcaption?: unknown; _comment?: unknown };
  categories?: { category?: { label?: unknown; vline?: unknown }[] }[];
  dataset?: { seriesname?: unknown; data?: { value?: unknown }[] }[];
}

/** Parse one of the two files. Throws when the shape is not the one checked above. */
export function parseNowcastFile(json: unknown): NowcastMonth[] {
  if (!Array.isArray(json) || json.length === 0) throw new Error("Cleveland Fed nowcast file: expected a list of charts");
  return (json as RawChart[]).map((ch, n) => {
    const sub = String(ch.chart?.subcaption ?? "");
    const m = /^(\d{4})-(\d{1,2})$/.exec(sub);
    if (!m) throw new Error(`Cleveland Fed nowcast file: chart ${n} has no reference month (got "${sub}")`);
    const year = Number(m[1]);
    const mon = Number(m[2]);
    const cats = ch.categories?.[0]?.category;
    if (!Array.isArray(cats) || !Array.isArray(ch.dataset)) throw new Error(`Cleveland Fed nowcast file: chart ${sub} has no labels or data`);
    // Day labels run forward from the reference month; a month number below it is in the next year.
    const days = cats
      .filter((c) => !c.vline)
      .map((c) => {
        const lm = /^(\d{2})\/(\d{2})$/.exec(String(c.label ?? ""));
        if (!lm) throw new Error(`Cleveland Fed nowcast file: chart ${sub} has a day label that is not MM/DD ("${String(c.label)}")`);
        const labelMonth = Number(lm[1]);
        return `${labelMonth >= mon ? year : year + 1}-${lm[1]}-${lm[2]}`;
      });
    const nowcast = { cpi: [], corecpi: [], pce: [], corepce: [] } as Record<Measure, DayValue[]>;
    const actual = { cpi: null, corecpi: null, pce: null, corepce: null } as Record<Measure, DayValue | null>;
    for (const s of ch.dataset) {
      const name = String(s.seriesname ?? "");
      const isNow = name in NOWCAST_SERIES;
      const isActual = name in ACTUAL_SERIES;
      if (!isNow && !isActual) continue;
      if (!Array.isArray(s.data) || s.data.length !== days.length) {
        throw new Error(`Cleveland Fed nowcast file: chart ${sub}, series "${name}" does not line up with the day labels`);
      }
      const points: DayValue[] = [];
      s.data.forEach((d, i) => {
        const raw = d?.value;
        if (raw === "" || raw === null || raw === undefined) return;
        const value = Number(raw);
        if (!Number.isFinite(value)) throw new Error(`Cleveland Fed nowcast file: chart ${sub}, series "${name}" has a value that is not a number`);
        points.push({ day: days[i]!, value });
      });
      if (isNow) nowcast[NOWCAST_SERIES[name]!] = points;
      else actual[ACTUAL_SERIES[name]!] = points[0] ?? null;
    }
    return { month: `${year}-${pad(mon)}`, updated: typeof ch.chart?._comment === "string" ? ch.chart._comment : null, nowcast, actual };
  });
}

/** A month whose nowcast stopped this long ago with no figure published (a release that never came) is not live. */
export const LIVE_WITHIN_DAYS = 45;

/**
 * Reference months with a nowcast and no published figure yet: the latest
 * value and its day. `today` (YYYY-MM-DD) drops months whose nowcast ended
 * long ago without a figure ever being published.
 */
export function liveNowcasts(
  months: NowcastMonth[],
  measure: Measure,
  today?: string,
): { month: string; value: number; asOf: string; updated: string | null }[] {
  const out: { month: string; value: number; asOf: string; updated: string | null }[] = [];
  for (const m of months) {
    const pts = m.nowcast[measure];
    const last = pts[pts.length - 1];
    if (m.actual[measure] || !last) continue;
    if (today && daysBetween(last.day, today) > LIVE_WITHIN_DAYS) continue;
    out.push({ month: m.month, value: last.value, asOf: last.day, updated: m.updated });
  }
  return out;
}

/**
 * How far off the nowcast has been at this distance from a release: for every
 * past month, the published figure minus the nowcast as it stood `daysBefore`
 * days before that month's release. Only months already published are used,
 * so nothing here can know the figure being forecast.
 */
export function errorSample(months: NowcastMonth[], measure: Measure, daysBefore: number): number[] {
  const out: number[] = [];
  for (const m of months) {
    const act = m.actual[measure];
    if (!act) continue;
    const cutoff = addDays(act.day, -Math.max(0, daysBefore));
    let used: DayValue | null = null;
    for (const p of m.nowcast[measure]) {
      if (p.day < act.day && p.day <= cutoff) used = p;
    }
    if (used) out.push(act.value - used.value);
  }
  return out;
}

export async function fetchNowcastFile(change: Change, opts: GetOptions): Promise<NowcastMonth[]> {
  return parseNowcastFile(await getJson<unknown>(CLEVELAND_FILES[change], { timeoutMs: 25_000, retries: 1, ...opts }));
}

/**
 * Replace each month's published figure with its first release (value and
 * the vintage day it came out), where one is on file. Returns how many were
 * replaced and how many months fell back to the file's own figure.
 */
export function withFirstReleases(
  months: NowcastMonth[],
  firstRelease: (measure: Measure, month: string) => DayValue | null,
): { months: NowcastMonth[]; replaced: number; fellBack: number; diffs: number[] } {
  let replaced = 0;
  let fellBack = 0;
  const diffs: number[] = [];
  const out = months.map((m) => {
    const actual = { ...m.actual };
    for (const measure of MEASURES) {
      if (!actual[measure]) continue;
      const fr = firstRelease(measure, m.month);
      if (fr) {
        diffs.push(Math.round(Math.abs(fr.value - actual[measure]!.value) * 1e4) / 1e4);
        actual[measure] = fr;
        replaced += 1;
      } else fellBack += 1;
    }
    return { ...m, actual };
  });
  return { months: out, replaced, fellBack, diffs };
}
