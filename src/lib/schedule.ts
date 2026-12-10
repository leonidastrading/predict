/**
 * Every job starts together every 30 minutes (vercel.json), so the database can
 * sleep in between. Start times drift by seconds and a stamp may be written a
 * minute or two into a run, so a "read at most every N minutes" timer that is
 * due within this much counts as due. Without it, a 30-minute timer would wait
 * for the run after next (60 minutes). Timing only: no rule constant changes.
 */
export const RUN_SLACK_MS = 5 * 60_000;
export const RUN_SLACK_MINUTES = RUN_SLACK_MS / 60_000;
