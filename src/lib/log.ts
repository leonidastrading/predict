// One-line JSON records for the Vercel logs, so a run can be reviewed without
// signing in to the app. Never pass a key, a token or a request header here.

export function logLine(record: Record<string, unknown>): void {
  if (process.env.VITEST) return;
  console.log(JSON.stringify(record));
}

/** Shorten free text for a log line. */
export function clipText(s: string | null | undefined, max: number): string {
  const t = (s ?? "").replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}
