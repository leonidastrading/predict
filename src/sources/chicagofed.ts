// Chicago Fed Labor Market Indicators: a public, read-only data source.
// Checked against the live site on 2026-12-01.
//   Page:  https://www.chicagofed.org/research/data/chicago-fed-labor-market-indicators/latest-release
//   Index: https://data.chicagofed.org/cfed-drm-chicago/CFLMI   (named in the page's provider tag)
//          -> { data: { chiLaborMarketIndicatorsJson: <url>, tableCsv: <url>, ... } }
//   Data:  chi-labor-market-indicators.json: { transmissionDt, series: [{ source_id, observations: [[day, value], ...] }] }
//          table.csv: one line per period with the report type, estimate month and forecast
//          (fields in double quotes since 2026-12-06, with a new "Reference Week Ending" column)
// The release comes twice a month ahead of the jobs report: "advance", then
// "final" a day or so before the report. It gives the forecast of the
// unemployment rate as percentiles (16, 25, 50, 75, 84).

import { getJson, getText, type GetOptions } from "@/lib/http";

export const CFLMI_PAGE = "https://www.chicagofed.org/research/data/chicago-fed-labor-market-indicators/latest-release";
export const CFLMI_INDEX = "https://data.chicagofed.org/cfed-drm-chicago/CFLMI";
/** Data files must live on this host; anything else in the index is refused. */
const DATA_HOST = "api.data.chicagofed.org";

export const PERCENTILES = [16, 25, 50, 75, 84] as const;
export type Percentile = (typeof PERCENTILES)[number];

export interface UnrateForecast {
  /** Reference month, "2026-11". */
  month: string;
  /** The reference-week date the source files use for this month. */
  referenceWeek: string;
  release: "advance" | "final";
  /** Percentiles of the forecast unemployment rate, in percent. */
  quantiles: Record<Percentile, number>;
  /** The file's own transmission time, as given. */
  transmitted: string | null;
}

interface CflmiFile {
  transmissionDt?: unknown;
  series?: { source_id?: unknown; observations?: unknown }[];
}

function seriesMap(file: CflmiFile): Map<string, Map<string, number | null>> {
  if (!file || !Array.isArray(file.series)) throw new Error("Chicago Fed labor file: expected a list of series");
  const out = new Map<string, Map<string, number | null>>();
  for (const s of file.series) {
    if (typeof s.source_id !== "string" || !Array.isArray(s.observations)) continue;
    const obs = new Map<string, number | null>();
    for (const o of s.observations as unknown[]) {
      if (!Array.isArray(o) || typeof o[0] !== "string") continue;
      const v = o[1] === null || o[1] === undefined || String(o[1]).trim() === "" ? null : Number(o[1]);
      obs.set(o[0], v !== null && Number.isFinite(v) ? v : null);
    }
    out.set(s.source_id, obs);
  }
  return out;
}

/** The newest reference week with a complete forecast; "final" wins over "advance" for the same week. */
export function parseCflmi(json: unknown): UnrateForecast {
  const file = json as CflmiFile;
  const series = seriesMap(file);
  const read = (kind: "ADV" | "FIN", day: string): Record<Percentile, number> | null => {
    const q = {} as Record<Percentile, number>;
    for (const p of PERCENTILES) {
      const v = series.get(`CFLMIFORECAST${kind}${p}`)?.get(day);
      if (v === null || v === undefined) return null;
      q[p] = v;
    }
    // Percentiles must rise; if they do not, the file is not what was checked.
    for (let i = 1; i < PERCENTILES.length; i++) {
      if (!(q[PERCENTILES[i]!] > q[PERCENTILES[i - 1]!])) throw new Error(`Chicago Fed labor file: forecast percentiles for ${day} are not in order`);
    }
    return q;
  };
  const days = [...(series.get("CFLMIFORECASTADV50")?.keys() ?? [])].sort();
  if (days.length === 0) throw new Error("Chicago Fed labor file: the forecast series is missing");
  for (const day of days.reverse()) {
    const fin = read("FIN", day);
    const adv = fin ? null : read("ADV", day);
    const q = fin ?? adv;
    if (!q) continue;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error(`Chicago Fed labor file: unexpected date "${day}"`);
    return {
      month: day.slice(0, 7),
      referenceWeek: day,
      release: fin ? "final" : "advance",
      quantiles: q,
      transmitted: typeof file.transmissionDt === "string" ? file.transmissionDt : null,
    };
  }
  throw new Error("Chicago Fed labor file: no reference week has a complete forecast");
}

/**
 * One CSV line into fields: a field may be wrapped in double quotes (with ""
 * for a quote inside), as table.csv has done since 2026-12-06.
 */
export function csvFields(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else if (ch === '"') quoted = false;
      else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      out.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  out.push(cur.trim());
  return out;
}

/** The "Latest Release" line of table.csv: report type, estimate month and the forecast. */
export function parseCflmiTable(csv: string): { release: "advance" | "final"; month: string; forecast: number } {
  const lines = csv.split(/\r?\n/).filter((l) => l.trim());
  const head = csvFields(lines[0] ?? "");
  const col = (name: string) => {
    const i = head.indexOf(name);
    if (i < 0) throw new Error(`Chicago Fed estimate table: column "${name}" is missing`);
    return i;
  };
  const type = col("Report Type");
  const month = col("Estimate Month");
  const period = col("Period Type");
  const forecast = col("Real-Time Unemployment Rate Forecast");
  for (const line of lines.slice(1)) {
    const c = csvFields(line);
    if (c[period] !== "Latest Release") continue;
    const rel = c[type]?.toLowerCase();
    const value = Number(c[forecast]);
    if ((rel !== "advance" && rel !== "final") || !/^\d{4}-\d{2}$/.test(c[month] ?? "") || !Number.isFinite(value)) {
      throw new Error("Chicago Fed estimate table: the latest-release line is not in the expected form");
    }
    return { release: rel, month: c[month]!, forecast: value };
  }
  throw new Error("Chicago Fed estimate table: no latest-release line");
}

function dataUrl(index: unknown, key: string): string {
  const url = (index as { data?: Record<string, unknown> })?.data?.[key];
  if (typeof url !== "string") throw new Error(`Chicago Fed index: "${key}" is missing`);
  const u = new URL(url);
  if (u.protocol !== "https:" || u.hostname !== DATA_HOST) throw new Error(`Chicago Fed index: "${key}" points somewhere unexpected`);
  return u.toString();
}

/**
 * Read the forecast. The data file gives the percentiles; the estimate table
 * names the report and month. The two must agree, or the read fails.
 */
export async function fetchUnrateForecast(opts: GetOptions): Promise<UnrateForecast> {
  const index = await getJson<unknown>(CFLMI_INDEX, { retries: 1, ...opts });
  const [file, table] = await Promise.all([
    getJson<unknown>(dataUrl(index, "chiLaborMarketIndicatorsJson"), { retries: 1, ...opts }),
    getText(dataUrl(index, "tableCsv"), { retries: 1, ...opts }),
  ]);
  return crossCheck(parseCflmi(file), parseCflmiTable(table));
}

export function crossCheck(f: UnrateForecast, t: ReturnType<typeof parseCflmiTable>): UnrateForecast {
  if (t.month !== f.month || t.release !== f.release || Math.abs(t.forecast - f.quantiles[50]) > 0.011) {
    throw new Error(
      `Chicago Fed files disagree: the data file says ${f.release} ${f.month} at ${f.quantiles[50]}, the estimate table says ${t.release} ${t.month} at ${t.forecast}`,
    );
  }
  return f;
}
