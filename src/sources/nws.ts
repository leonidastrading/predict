// National Weather Service API (api.weather.gov): a public, read-only data
// source, no key. Documented at
// https://www.weather.gov/documentation/services-web-api and checked against
// live responses on 2026-12-01.
//   GET /stations/{id}                       geometry.coordinates [lon, lat], properties.name, properties.timeZone
//   GET /points/{lat},{lon}                  properties.gridId, gridX, gridY (the forecast grid square for that spot)
//   GET /gridpoints/{office}/{x},{y}         properties.maxTemperature / minTemperature:
//                                            { uom: "wmoUnit:degC", values: [{ validTime: "<start>/<ISO duration>", value }] }
//   GET /products/types/CLI/locations/{loc}  "@graph": [{ id, issuanceTime }]  (the daily climate reports, newest first)
//   GET /products/{id}                       productText (the report as plain text)
// The service asks callers to identify themselves with a User-Agent; the
// app's generic one is sent, with no personal contact details.

import { contactUserAgent } from "@/lib/contact";
import { getJson, type GetOptions } from "@/lib/http";

export const NWS_BASE = "https://api.weather.gov";
const ACCEPT_TYPES = "application/geo+json, application/ld+json, application/json";
/** The service asks callers to identify themselves; the owner's contact comes from CONTACT_EMAIL in Vercel. */
const ACCEPT = () => ({ accept: ACCEPT_TYPES, "user-agent": contactUserAgent() });

export interface StationInfo {
  /** For example "KNYC". */
  stationId: string;
  name: string;
  lat: number;
  lon: number;
  timeZone: string;
  gridId: string;
  gridX: number;
  gridY: number;
}

export function parseStation(stationId: string, station: unknown, point: unknown): StationInfo {
  const s = station as { geometry?: { coordinates?: unknown[] }; properties?: { name?: unknown; timeZone?: unknown } };
  const p = (point as { properties?: { gridId?: unknown; gridX?: unknown; gridY?: unknown } })?.properties;
  const [lon, lat] = s?.geometry?.coordinates ?? [];
  if (typeof lon !== "number" || typeof lat !== "number" || typeof s.properties?.timeZone !== "string") {
    throw new Error(`NWS station ${stationId}: no position or time zone in the reply`);
  }
  if (typeof p?.gridId !== "string" || typeof p.gridX !== "number" || typeof p.gridY !== "number") {
    throw new Error(`NWS station ${stationId}: no forecast grid square in the reply`);
  }
  return {
    stationId, name: typeof s.properties.name === "string" ? s.properties.name : stationId, lat, lon,
    timeZone: s.properties.timeZone, gridId: p.gridId, gridX: p.gridX, gridY: p.gridY,
  };
}

export async function fetchStation(stationId: string, opts: GetOptions): Promise<StationInfo> {
  if (!/^[A-Z]{4}$/.test(stationId)) throw new Error(`"${stationId}" is not a station id`);
  const o = { retries: 1, ...opts, headers: ACCEPT() };
  const station = await getJson<{ geometry?: { coordinates?: number[] } }>(`${NWS_BASE}/stations/${stationId}`, o);
  const [lon, lat] = station.geometry?.coordinates ?? [];
  if (typeof lon !== "number" || typeof lat !== "number") throw new Error(`NWS station ${stationId}: no position in the reply`);
  const point = await getJson<unknown>(`${NWS_BASE}/points/${lat.toFixed(4)},${lon.toFixed(4)}`, o);
  return parseStation(stationId, station, point);
}

// ---- time zones ----

/** Local time minus UTC at this instant in a zone, in milliseconds. */
function zoneOffsetMs(at: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(at);
  const get = (t: string) => Number(parts.find((x) => x.type === t)?.value);
  return Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second")) - at.getTime();
}

/** The calendar day (YYYY-MM-DD) an instant falls on in a zone. */
export function localDay(at: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
}

/** The instant a calendar day begins (local midnight) in a zone. */
export function dayStart(day: string, timeZone: string): Date {
  const guess = Date.parse(`${day}T00:00:00Z`);
  const first = guess - zoneOffsetMs(new Date(guess), timeZone);
  return new Date(guess - zoneOffsetMs(new Date(first), timeZone));
}

// ---- the forecast grid ----

export type TempKind = "tmax" | "tmin";

export interface DailyTemp {
  kind: TempKind;
  /** The local calendar day the value is for. */
  day: string;
  valueF: number;
  /** The period the service says the value covers, as given. */
  validTime: string;
  /** True when the period is cut short (the day is already under way). */
  partial: boolean;
}

/** "PT13H", "P7DT5H" -> hours. */
export function durationHours(iso: string): number {
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?)?$/.exec(iso);
  if (!m) throw new Error(`NWS grid: "${iso}" is not a duration this reader knows`);
  return Number(m[1] ?? 0) * 24 + Number(m[2] ?? 0) + Number(m[3] ?? 0) / 60;
}

interface GridSeries {
  uom?: unknown;
  values?: { validTime?: unknown; value?: unknown }[];
}

/**
 * Daily highs and lows from a grid square's forecast. A high belongs to the
 * local day its period starts on; a low to the local day its period ends on
 * (the overnight low that runs into that morning).
 */
export function parseGridTemps(json: unknown, timeZone: string): DailyTemp[] {
  const props = (json as { properties?: Record<string, GridSeries> })?.properties;
  if (!props) throw new Error("NWS grid: no properties in the reply");
  const out = new Map<string, DailyTemp>();
  for (const [field, kind] of [["maxTemperature", "tmax"], ["minTemperature", "tmin"]] as const) {
    const series = props[field];
    if (!series || !Array.isArray(series.values)) throw new Error(`NWS grid: ${field} is missing`);
    if (series.uom !== "wmoUnit:degC") throw new Error(`NWS grid: ${field} is in "${String(series.uom)}", not degrees Celsius`);
    for (const v of series.values) {
      if (typeof v.validTime !== "string" || typeof v.value !== "number") continue;
      const [startText, dur] = v.validTime.split("/");
      const start = new Date(startText ?? "");
      if (Number.isNaN(start.getTime()) || !dur) throw new Error(`NWS grid: unreadable period "${v.validTime}"`);
      const hours = durationHours(dur);
      const end = new Date(start.getTime() + hours * 3600_000);
      // One second before the end, so a period ending exactly at midnight stays on its own day.
      const day = kind === "tmax" ? localDay(start, timeZone) : localDay(new Date(end.getTime() - 1000), timeZone);
      const t: DailyTemp = { kind, day, valueF: Math.round((v.value * 9 / 5 + 32) * 10) / 10, validTime: v.validTime, partial: hours < 10 };
      const k = `${kind}|${day}`;
      const have = out.get(k);
      // If the day appears twice, the full period wins over a cut-short one.
      if (!have || (have.partial && !t.partial)) out.set(k, t);
    }
  }
  return [...out.values()];
}

export const gridUrl = (s: Pick<StationInfo, "gridId" | "gridX" | "gridY">) => `${NWS_BASE}/gridpoints/${s.gridId}/${s.gridX},${s.gridY}`;

export async function fetchGridTemps(s: StationInfo, opts: GetOptions): Promise<DailyTemp[]> {
  return parseGridTemps(await getJson<unknown>(gridUrl(s), { retries: 1, timeoutMs: 20_000, ...opts, headers: ACCEPT() }), s.timeZone);
}

// ---- the daily climate report ----

export interface ClimateReport {
  /** The day the report summarises. */
  day: string;
  /** False for the afternoon report, which covers only part of the day. */
  complete: boolean;
  maxF: number | null;
  minF: number | null;
}

const MONTHS = ["JANUARY", "FEBRUARY", "MARCH", "APRIL", "MAY", "JUNE", "JULY", "AUGUST", "SEPTEMBER", "OCTOBER", "NOVEMBER", "DECEMBER"];

/** Read the day, and the observed high and low, from a Climatological Report (Daily). */
export function parseClimateReport(text: string): ClimateReport {
  const head = /\.\.\.THE .+? CLIMATE SUMMARY FOR ([A-Z]+) (\d{1,2}) (\d{4})\.\.\./.exec(text);
  const month = head ? MONTHS.indexOf(head[1]!) : -1;
  if (!head || month < 0) throw new Error("NWS climate report: no summary line");
  const day = `${head[3]}-${String(month + 1).padStart(2, "0")}-${head[2]!.padStart(2, "0")}`;
  const section = /TEMPERATURE \(F\)([\s\S]*?)(?:\n\s*\n|PRECIPITATION)/.exec(text)?.[1] ?? "";
  const value = (label: string): number | null => {
    const m = new RegExp(`^\\s*${label}\\s+(-?\\d+)R?\\b`, "m").exec(section);
    return m ? Number(m[1]) : null;
  };
  // The morning report covers the whole of yesterday; the afternoon one says "VALID TODAY AS OF".
  const complete = /^\s*YESTERDAY\s*$/m.test(section) && !/VALID (TODAY )?AS OF/.test(text);
  return { day, complete, maxF: value("MAXIMUM"), minF: value("MINIMUM") };
}

export interface ClimateListing {
  id: string;
  issuanceTime: string;
}

export async function fetchClimateList(location: string, opts: GetOptions): Promise<ClimateListing[]> {
  if (!/^[A-Z]{3}$/.test(location)) throw new Error(`"${location}" is not a climate report location`);
  const res = await getJson<{ "@graph"?: { id?: unknown; issuanceTime?: unknown }[] }>(
    `${NWS_BASE}/products/types/CLI/locations/${location}`,
    { retries: 1, ...opts, headers: ACCEPT() },
  );
  return (res["@graph"] ?? [])
    .filter((x): x is ClimateListing => typeof x.id === "string" && typeof x.issuanceTime === "string")
    .map((x) => ({ id: x.id, issuanceTime: x.issuanceTime }));
}

export const productUrl = (id: string) => `${NWS_BASE}/products/${id}`;

export async function fetchClimateReport(id: string, opts: GetOptions): Promise<ClimateReport> {
  if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error("not a product id");
  const res = await getJson<{ productText?: unknown }>(productUrl(id), { retries: 1, ...opts, headers: ACCEPT() });
  if (typeof res.productText !== "string") throw new Error("NWS climate report: no text in the reply");
  return parseClimateReport(res.productText);
}
