// All times shown to the owner are Eastern Time (America/New_York).

const fmt = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
  timeZoneName: "short",
});

const dayFmt = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

export function toDate(v: Date | string | number | null | undefined): Date | null {
  if (v === null || v === undefined || v === "") return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** "Dec 1, 2026, 9:05 AM EST" */
export function fmtET(v: Date | string | number | null | undefined): string {
  const d = toDate(v);
  return d ? fmt.format(d) : "not known";
}

/** Calendar date in ET as YYYY-MM-DD (used for daily caps and day boundaries). */
export function etDay(v: Date | string | number = new Date()): string {
  const d = toDate(v) ?? new Date();
  return dayFmt.format(d);
}

const hourFmt = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", hourCycle: "h23" });

/** Hour of the day in ET, 0 to 23. */
export function etHour(v: Date | string | number = new Date()): number {
  return Number(hourFmt.format(toDate(v) ?? new Date()));
}

/** Plain-language age: "about 5 minutes ago". Uses "about", never a tilde. */
export function ago(v: Date | string | number | null | undefined, now: Date = new Date()): string {
  const d = toDate(v);
  if (!d) return "never";
  const s = Math.round((now.getTime() - d.getTime()) / 1000);
  if (s < 0) return "in the future";
  if (s < 60) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `about ${m} minute${m === 1 ? "" : "s"} ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `about ${h} hour${h === 1 ? "" : "s"} ago`;
  const days = Math.round(h / 24);
  return `about ${days} days ago`;
}
