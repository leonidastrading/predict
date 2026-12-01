import { getJson, getText, type GetOptions } from "@/lib/http";

// Official data read straight from the source, no key. Formats as served on
// 2026-12-01 (checked against the live replies):
// - NY Fed Markets API: refRates[].effectiveDate, percentRate, percentiles, volumeInBillions.
// - Treasury daily par yield curve XML: G_NEW_DATE blocks with NEW_DATE (MM-DD-YYYY) and BC_* tenors.
// - Freddie Mac PMMS history CSV: date (M/D/YYYY), pmms30, pmms15, ...
// - NASA GISTEMP v4 global land-ocean CSV: Year, Jan..Dec ("***" when not out yet), anomaly in deg C.
// - NOAA NCEI Climate at a Glance global CSV: "#" header lines, then Year, Departure (deg C), one month per file.
// - USGS earthquake GeoJSON summary feeds: features[].properties.mag, place, time (ms), url.
// - National Hurricane Center CurrentStorms.json: activeStorms[].

export interface Reading {
  source: string;
  subject: string;
  value: number;
  unit: string;
  day: string;
  detail: Record<string, unknown>;
  url: string;
}

const num = (s: unknown) => {
  const n = typeof s === "number" ? s : Number(String(s ?? "").trim());
  return Number.isFinite(n) ? n : null;
};

// ---------- NY Fed ----------
export const NYFED_RATES = {
  SOFR: "https://markets.newyorkfed.org/api/rates/secured/sofr/last/5.json",
  EFFR: "https://markets.newyorkfed.org/api/rates/unsecured/effr/last/5.json",
} as const;

export function parseNyFedRates(name: string, j: { refRates?: Record<string, unknown>[] }): Reading[] {
  return (j.refRates ?? [])
    .filter((r) => typeof r.effectiveDate === "string" && num(r.percentRate) !== null)
    .map((r) => ({
      source: "nyfed.rates",
      subject: `${name}:${r.effectiveDate as string}`,
      value: num(r.percentRate)!,
      unit: "percent",
      day: r.effectiveDate as string,
      detail: {
        p1: num(r.percentPercentile1), p25: num(r.percentPercentile25), p75: num(r.percentPercentile75), p99: num(r.percentPercentile99),
        volumeBillions: num(r.volumeInBillions), targetFrom: num(r.targetRateFrom), targetTo: num(r.targetRateTo),
      },
      url: "https://www.newyorkfed.org/markets/reference-rates",
    }));
}

// ---------- Treasury ----------
export const TREASURY_YIELD_XML = "https://home.treasury.gov/sites/default/files/interest-rates/yield.xml";

export function parseTreasuryYields(xml: string): Reading[] {
  const out: Reading[] = [];
  for (const m of xml.matchAll(/<G_NEW_DATE>([\s\S]*?)<\/G_NEW_DATE>/g)) {
    const block = m[1]!;
    const d = /<NEW_DATE>(\d{2})-(\d{2})-(\d{4})<\/NEW_DATE>/.exec(block);
    if (!d) continue;
    const day = `${d[3]}-${d[1]}-${d[2]}`;
    const tenors: Record<string, number> = {};
    for (const t of block.matchAll(/<BC_([0-9A-Z_]+?)>([^<]*)<\/BC_\1>/g)) {
      if (t[1] === "30YEARDISPLAY") continue;
      const v = num(t[2]);
      if (v !== null && t[2]!.trim() !== "") tenors[t[1]!] = v;
    }
    if (tenors["10YEAR"] === undefined) continue;
    out.push({
      source: "treasury.yields",
      subject: `UST:${day}`,
      value: tenors["10YEAR"],
      unit: "10-year par yield, percent",
      day,
      detail: { tenors },
      url: "https://home.treasury.gov/resource-center/data-chart-center/interest-rates",
    });
  }
  return out;
}

// ---------- Freddie Mac PMMS ----------
export const PMMS_CSV = "https://www.freddiemac.com/pmms/docs/PMMS_history.csv";

export function parsePmms(csv: string, keep = 4): Reading[] {
  const lines = csv.trim().split(/\r?\n/);
  const rows = lines.slice(1).map((l) => l.split(",").map((c) => c.replace(/^"|"$/g, "")));
  return rows
    .slice(-keep)
    .map((c): Reading | null => {
      const [mo, da, yr] = (c[0] ?? "").split("/");
      const day = `${yr}-${String(mo).padStart(2, "0")}-${String(da).padStart(2, "0")}`;
      const v30 = num(c[1]);
      return v30 === null
        ? null
        : {
            source: "freddiemac.pmms",
            subject: `PMMS30:${day}`,
            value: v30,
            unit: "30-year fixed mortgage rate, percent",
            day,
            detail: { pmms15: num(c[3]) },
            url: "https://www.freddiemac.com/pmms",
          };
    })
    .filter((x): x is Reading => x !== null);
}

// ---------- NASA GISTEMP ----------
export const GISTEMP_CSV = "https://data.giss.nasa.gov/gistemp/tabledata_v4/GLB.Ts+dSST.csv";
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** The latest months published (anomaly in deg C against 1951-1980). */
export function parseGistemp(csv: string, keep = 3): Reading[] {
  const lines = csv.trim().split(/\r?\n/);
  const head = lines.findIndex((l) => l.startsWith("Year,"));
  const cols = lines[head]!.split(",");
  const out: Reading[] = [];
  for (const l of lines.slice(head + 1)) {
    const c = l.split(",");
    const year = c[0];
    MONTHS.forEach((mon, i) => {
      const v = num(c[cols.indexOf(mon)]);
      if (v === null || (c[cols.indexOf(mon)] ?? "").includes("*")) return;
      const month = `${year}-${String(i + 1).padStart(2, "0")}`;
      out.push({
        source: "nasa.gistemp",
        subject: `GISTEMP:${month}`,
        value: v,
        unit: "global land-ocean anomaly, deg C (1951-1980 base)",
        day: `${month}-01`,
        detail: {},
        url: "https://data.giss.nasa.gov/gistemp/",
      });
    });
  }
  return out.slice(-keep);
}

// ---------- NOAA NCEI global ----------
export const noaaGlobalCsv = (month: number, year: number) =>
  `https://www.ncei.noaa.gov/access/monitoring/climate-at-a-glance/global/time-series/globe/land_ocean/1/${month}/1850-${year}/data.csv`;

export function parseNoaaGlobal(csv: string, month: number): Reading | null {
  const rows = csv
    .split(/\r?\n/)
    .filter((l) => /^\d{4},/.test(l))
    .map((l) => l.split(","));
  const last = rows[rows.length - 1];
  if (!last) return null;
  const v = num(last[1]);
  if (v === null) return null;
  const m = `${last[0]}-${String(month).padStart(2, "0")}`;
  return {
    source: "noaa.global",
    subject: `NOAAGLOBAL:${m}`,
    value: v,
    unit: "global land and ocean departure, deg C (1901-2000 base)",
    day: `${m}-01`,
    detail: {},
    url: "https://www.ncei.noaa.gov/access/monitoring/climate-at-a-glance/global/time-series",
  };
}

// ---------- USGS ----------
export const USGS_DAY = "https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/4.5_day.geojson";

export function parseUsgs(j: { features?: { id?: string; properties?: { mag?: number; place?: string; time?: number; url?: string } }[] }, day: string): Reading {
  const qs = (j.features ?? []).filter((f) => typeof f.properties?.mag === "number");
  const biggest = [...qs].sort((a, b) => b.properties!.mag! - a.properties!.mag!)[0];
  return {
    source: "usgs.quakes",
    subject: `quakes4.5:${day}`,
    value: qs.length,
    unit: "earthquakes of magnitude 4.5 or more in the past day",
    day,
    detail: {
      largest: biggest ? { mag: biggest.properties!.mag, place: biggest.properties!.place, time: biggest.properties!.time, url: biggest.properties!.url } : null,
      m6plus: qs.filter((f) => f.properties!.mag! >= 6).length,
    },
    url: "https://earthquake.usgs.gov/earthquakes/map/",
  };
}

// ---------- National Hurricane Center ----------
export const NHC_STORMS = "https://www.nhc.noaa.gov/CurrentStorms.json";

export function parseNhc(j: { activeStorms?: { id?: string; name?: string; classification?: string; intensity?: string }[] }, day: string): Reading {
  const s = j.activeStorms ?? [];
  return {
    source: "nhc.storms",
    subject: `storms:${day}`,
    value: s.length,
    unit: "active storms",
    day,
    detail: { storms: s.map((x) => ({ id: x.id, name: x.name, classification: x.classification, intensity: x.intensity })) },
    url: "https://www.nhc.noaa.gov/",
  };
}

// ---------- reading them all ----------
export async function readOfficial(opts: GetOptions, today: string): Promise<{ readings: Reading[]; errors: string[] }> {
  const readings: Reading[] = [];
  const errors: string[] = [];
  const tryRead = async (name: string, f: () => Promise<Reading[]>) => {
    try {
      readings.push(...(await f()));
    } catch (e) {
      errors.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };
  for (const [name, url] of Object.entries(NYFED_RATES)) await tryRead(`NY Fed ${name}`, async () => parseNyFedRates(name, await getJson(url, opts)));
  await tryRead("Treasury yield curve", async () => parseTreasuryYields(await getText(TREASURY_YIELD_XML, opts)).slice(-5));
  await tryRead("Freddie Mac PMMS", async () => parsePmms(await getText(PMMS_CSV, opts)));
  await tryRead("NASA GISTEMP", async () => parseGistemp(await getText(GISTEMP_CSV, opts)));
  await tryRead("NOAA global temperature", async () => {
    const now = new Date(`${today}T12:00:00Z`);
    const out: Reading[] = [];
    for (const back of [1, 2]) {
      const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1));
      const r = parseNoaaGlobal(await getText(noaaGlobalCsv(d.getUTCMonth() + 1, d.getUTCFullYear()), opts), d.getUTCMonth() + 1);
      if (r && r.day.startsWith(`${d.getUTCFullYear()}-`)) out.push(r);
    }
    return out;
  });
  await tryRead("USGS earthquakes", async () => [parseUsgs(await getJson(USGS_DAY, opts), today)]);
  await tryRead("National Hurricane Center", async () => [parseNhc(await getJson(NHC_STORMS, opts), today)]);
  return { readings, errors };
}
