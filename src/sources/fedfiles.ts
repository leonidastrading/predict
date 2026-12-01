import { getBuffer, type GetOptions } from "@/lib/http";
import { excelDay, openXlsx, type Workbook } from "@/lib/xlsx";

// Three public data files from the Federal Reserve Banks, read as published
// (checked against the live files on 2026-12-01; each is linked from its page,
// except the NY Fed file, which its page loads by script from the same host):
//
// - Atlanta Fed GDPNow workbook: sheet "TrackRecord" (quarter, GDPNow's
//   forecast right before BEA's advance estimate, the advance estimate, its
//   release date) and sheets "TrackingDeepArchives" and "TrackingArchives"
//   (every GDPNow update: forecast date, quarter, "GDP Nowcast").
// - New York Fed Staff Nowcast: sheet "Forecasts By Horizon" (forecast date,
//   reference quarter "2026:Q4", backcast, nowcast, forecast).
// - Atlanta Fed Market Probability Tracker: sheet "DATA" (date,
//   reference_start, target_range, field, value), from CME 3-month SOFR
//   options. "Prob: ..." fields are percents; rates are in basis points.

export const GDPNOW_FILE =
  "https://www.atlantafed.org/-/media/Project/Atlanta/FRBA/Documents/research-and-data/data/gdpnow/GDPTrackingModelDataAndForecasts.xlsx";
export const NYFED_PAGE = "https://www.newyorkfed.org/research/policy/nowcast";
export const NYFED_FILE =
  "https://www.newyorkfed.org/medialibrary/Research/Interactives/Data/NowCast/Downloads/New-York-Fed-Staff-Nowcast_download_data.xlsx";
export const MPT_PAGE = "https://www.atlantafed.org/research-and-data/data/market-probability-tracker";
export const MPT_FILE =
  "https://www.atlantafed.org/-/media/Project/Atlanta/FRBA/Documents/research-and-data/data/market-probability-tracker/mpt_histdata.xlsx";

const num = (s: string | undefined) => {
  if (s === undefined || s.trim() === "" || s.startsWith("#")) return null;
  const n = Number(s.trim());
  return Number.isFinite(n) ? n : null;
};
const quarterOf = (day: string) => `${day.slice(0, 4)}Q${Math.floor((Number(day.slice(5, 7)) - 1) / 3) + 1}`;

// ---------- GDPNow's own track record ----------

export interface GdpNowHistory {
  /** One row per quarter with an advance estimate. */
  quarters: { quarter: string; release: string; advance: number; finalForecast: number | null }[];
  /** Every GDPNow update: forecast day, quarter, value. */
  updates: { day: string; quarter: string; value: number }[];
}

function headerIndex(rows: string[][], label: string): { row: number; col: number } {
  for (let r = 0; r < Math.min(rows.length, 10); r++) {
    const c = rows[r]!.findIndex((x) => x.trim().toLowerCase() === label.toLowerCase());
    if (c >= 0) return { row: r, col: c };
  }
  throw new Error(`column "${label}" not found`);
}

export function parseGdpNowHistory(wb: Workbook): GdpNowHistory {
  const tr = wb.rows("TrackRecord");
  const h = headerIndex(tr, "Quarter being forecasted");
  const adv = headerIndex(tr, "BEA's Advance Estimate").col;
  const fin = headerIndex(tr, "Model Forecast Right Before BEA's Advance Estimate").col;
  const rel = headerIndex(tr, "Release Date").col;
  const quarters: GdpNowHistory["quarters"] = [];
  for (const r of tr.slice(h.row + 1)) {
    const q = num(r[h.col]);
    const a = num(r[adv]);
    const d = num(r[rel]);
    if (q === null || a === null || d === null) continue;
    quarters.push({ quarter: quarterOf(excelDay(q)), release: excelDay(d), advance: a, finalForecast: num(r[fin]) });
  }
  const updates: GdpNowHistory["updates"] = [];
  for (const sheet of ["TrackingDeepArchives", "TrackingArchives"]) {
    if (!wb.sheetNames.includes(sheet)) continue;
    const rows = wb.rows(sheet);
    const fd = headerIndex(rows, "Forecast Date");
    const qc = headerIndex(rows, "Quarter being forecasted").col;
    const gc = headerIndex(rows, "GDP Nowcast").col;
    for (const r of rows.slice(fd.row + 1)) {
      const d = num(r[fd.col]);
      const q = num(r[qc]);
      const v = num(r[gc]);
      if (d === null || q === null || v === null) continue;
      updates.push({ day: excelDay(d), quarter: quarterOf(excelDay(q)), value: v });
    }
  }
  updates.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
  return { quarters, updates };
}

const dayMs = 86_400_000;
const shift = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * dayMs).toISOString().slice(0, 10);

/**
 * For each distance d (days before the advance estimate), how far off GDPNow
 * was in each past quarter: the advance estimate less GDPNow's latest update
 * made on or before d days ahead (and no more than `staleDays` older than
 * that). Only quarters released before `asOf` count.
 */
export function gdpNowErrorsByDays(h: GdpNowHistory, asOf: string, maxDays: number, staleDays = 7): Record<string, number[]> {
  const byQuarter = new Map<string, { day: string; value: number }[]>();
  for (const u of h.updates) byQuarter.set(u.quarter, [...(byQuarter.get(u.quarter) ?? []), u]);
  const out: Record<string, number[]> = {};
  for (let d = 1; d <= maxDays; d++) {
    const errs: number[] = [];
    for (const q of h.quarters) {
      if (q.release >= asOf) continue;
      const cutoff = shift(q.release, -d);
      const ups = byQuarter.get(q.quarter) ?? [];
      let best: { day: string; value: number } | null = null;
      for (const u of ups) if (u.day <= cutoff) best = u;
      if (!best || best.day < shift(cutoff, -staleDays)) continue;
      errs.push(Math.round((q.advance - best.value) * 1e4) / 1e4);
    }
    out[String(d)] = errs.sort((a, b) => a - b);
  }
  return out;
}

export async function fetchGdpNowHistory(opts: GetOptions): Promise<GdpNowHistory> {
  return parseGdpNowHistory(openXlsx(await getBuffer(GDPNOW_FILE, opts)));
}

// ---------- NY Fed Staff Nowcast ----------

export interface NyFedNowcast {
  day: string;
  quarter: string;
  value: number;
}

/** The latest nowcast for each quarter (the "Nowcast (current quarter)" column). */
export function parseNyFed(wb: Workbook): NyFedNowcast[] {
  const rows = wb.rows("Forecasts By Horizon");
  const h = headerIndex(rows, "Forecast date");
  const qc = headerIndex(rows, "Reference quarter").col;
  const nc = headerIndex(rows, "Nowcast (current quarter)").col;
  const latest = new Map<string, NyFedNowcast>();
  for (const r of rows.slice(h.row + 1)) {
    const d = num(r[h.col]);
    const v = num(r[nc]);
    const q = /^(\d{4}):Q([1-4])$/.exec((r[qc] ?? "").trim());
    if (d === null || v === null || !q) continue;
    const row = { day: excelDay(d), quarter: `${q[1]}Q${q[2]}`, value: v };
    const prev = latest.get(row.quarter);
    if (!prev || prev.day <= row.day) latest.set(row.quarter, row);
  }
  return [...latest.values()].sort((a, b) => (a.quarter < b.quarter ? -1 : 1));
}

export async function fetchNyFed(opts: GetOptions): Promise<NyFedNowcast[]> {
  return parseNyFed(openXlsx(await getBuffer(NYFED_FILE, opts)));
}

// ---------- Atlanta Fed Market Probability Tracker ----------

export interface MptWindow {
  date: string;
  windowStart: string;
  targetRange: string;
  /** Percent: chance that average 3-month SOFR over the window falls in each 25-basis-point range. */
  probabilities: Record<string, number>;
  /** Other statistics as published (basis points or percent, by field name). */
  stats: Record<string, number>;
}

/** The latest observation date's rows, one entry per reference window. */
export function parseMpt(rows: string[][]): MptWindow[] {
  const data = rows.filter((r) => /^\d{4}-\d{2}-\d{2}$/.test((r[0] ?? "").trim()));
  if (data.length === 0) return [];
  const last = data.reduce((m, r) => (r[0]! > m ? r[0]! : m), "");
  const out = new Map<string, MptWindow>();
  for (const r of data) {
    if (r[0] !== last) continue;
    const start = num(r[1]);
    const v = num(r[4]);
    if (start === null || v === null) continue;
    const windowStart = excelDay(start);
    const w = out.get(windowStart) ?? { date: last, windowStart, targetRange: (r[2] ?? "").trim(), probabilities: {}, stats: {} };
    const field = (r[3] ?? "").trim();
    const range = /^Prob: (\d+)bps - (\d+)bps$/.exec(field);
    if (range) w.probabilities[`${range[1]}-${range[2]}`] = v;
    else w.stats[field] = v;
    out.set(windowStart, w);
  }
  return [...out.values()].sort((a, b) => (a.windowStart < b.windowStart ? -1 : 1));
}

export async function fetchMpt(opts: GetOptions): Promise<MptWindow[]> {
  // The data sheet is large and in date order; only its end holds the latest date.
  return parseMpt(openXlsx(await getBuffer(MPT_FILE, opts)).rows("DATA", { tailBytes: 3_000_000 }));
}
