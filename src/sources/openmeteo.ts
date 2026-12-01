import { getJson, type GetOptions } from "@/lib/http";

// Open-Meteo ensemble API (ensemble-api.open-meteo.com/v1/ensemble), free for
// non-commercial use, no key. One request per station gives every ensemble
// member's daily high and low at the station's position, in degrees
// Fahrenheit, on the station's local days. The reply's "daily" block holds
// "time" and, for each variable, one array per member (the control run and
// keys ending "_memberNN"); every such array is read as one member.

export const OPEN_METEO_ENSEMBLE = "https://ensemble-api.open-meteo.com/v1/ensemble";
/** ECMWF's ensemble (51 members). */
export const ENSEMBLE_MODEL = "ecmwf_ifs025";

export interface EnsembleDay {
  day: string;
  tmax: number[];
  tmin: number[];
}

export function parseEnsemble(j: { daily?: Record<string, unknown> }): EnsembleDay[] {
  const d = j.daily ?? {};
  const time = Array.isArray(d.time) ? (d.time as string[]) : [];
  const members = (prefix: string) =>
    Object.entries(d)
      .filter(([k, v]) => (k === prefix || new RegExp(`^${prefix}_member\\d+$`).test(k)) && Array.isArray(v))
      .map(([, v]) => v as (number | null)[]);
  const highs = members("temperature_2m_max");
  const lows = members("temperature_2m_min");
  return time.map((day, i) => ({
    day,
    tmax: highs.map((m) => m[i]).filter((x): x is number => typeof x === "number"),
    tmin: lows.map((m) => m[i]).filter((x): x is number => typeof x === "number"),
  }));
}

export async function fetchEnsemble(lat: number, lon: number, timeZone: string, days: number, opts: GetOptions): Promise<EnsembleDay[]> {
  const url =
    `${OPEN_METEO_ENSEMBLE}?latitude=${lat.toFixed(4)}&longitude=${lon.toFixed(4)}` +
    `&daily=temperature_2m_max,temperature_2m_min&models=${ENSEMBLE_MODEL}` +
    `&temperature_unit=fahrenheit&timezone=${encodeURIComponent(timeZone)}&forecast_days=${days}`;
  return parseEnsemble(await getJson(url, { retries: 1, ...opts }));
}

/**
 * The share of members whose value, rounded to a whole degree as the climate
 * report publishes it, lands in the market's range; smoothed so that no
 * member count gives certainty.
 */
export function ensembleProb(members: number[], range: { lo: number | null; hi: number | null }): { p: number; inRange: number; n: number } {
  let inRange = 0;
  for (const m of members) {
    const v = Math.round(m);
    if ((range.lo === null || v >= range.lo) && (range.hi === null || v <= range.hi)) inRange += 1;
  }
  return { p: (inRange + 1) / (members.length + 2), inRange, n: members.length };
}
