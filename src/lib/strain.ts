import { getPool } from "@/lib/db";
import { logLine } from "@/lib/log";

// Every scheduled job can land on the same server process, so one job doing a
// long sum, or holding every database connection, holds all the others up and
// runs out their time budgets. While any job runs this watches for both, and
// when the last one ends it writes one log line. It changes nothing.

/** A gap this much longer than the tick means the process was held up. */
const TICK_MS = 100;
const STALL_MS = 1000;

interface Watch {
  startedAt: number;
  last: number;
  timer: NodeJS.Timeout;
  stalls: { at: string; ms: number }[];
  jobs: Set<string>;
  maxWaiting: number;
  waitingTicks: number;
  ticks: number;
  cpu: NodeJS.CpuUsage;
}

let active = 0;
let watch: Watch | null = null;

function begin(job: string): void {
  active += 1;
  if (watch) {
    watch.jobs.add(job);
    return;
  }
  const now = Date.now();
  const w: Watch = { startedAt: now, last: now, timer: setInterval(() => tick(w), TICK_MS), stalls: [], jobs: new Set([job]), maxWaiting: 0, waitingTicks: 0, ticks: 0, cpu: process.cpuUsage() };
  w.timer.unref();
  watch = w;
}

function tick(w: Watch): void {
  const now = Date.now();
  const late = now - w.last - TICK_MS;
  if (late >= STALL_MS) w.stalls.push({ at: new Date(w.last).toISOString().slice(11, 19), ms: late });
  w.last = now;
  w.ticks += 1;
  const waiting = getPool().waitingCount;
  if (waiting > 0) w.waitingTicks += 1;
  w.maxWaiting = Math.max(w.maxWaiting, waiting);
}

function end(): void {
  active -= 1;
  if (active > 0 || !watch) return;
  const w = watch;
  watch = null;
  clearInterval(w.timer);
  tick(w);
  const cpu = process.cpuUsage(w.cpu);
  logLine({
    strain: {
      jobs: w.jobs.size,
      seconds: Math.round((Date.now() - w.startedAt) / 100) / 10,
      cpuSeconds: Math.round((cpu.user + cpu.system) / 1e5) / 10,
      heldUpSeconds: Math.round(w.stalls.reduce((s, x) => s + x.ms, 0) / 100) / 10,
      longestMs: Math.max(0, ...w.stalls.map((x) => x.ms)),
      stalls: w.stalls.slice(0, 30),
      maxWaitingForDatabase: w.maxWaiting,
      shareOfTimeWaitingForDatabase: Math.round((w.waitingTicks / w.ticks) * 100) / 100,
    },
  });
}

/** Run a job while watching the process it shares with the others. */
export async function watched<T>(job: string, fn: () => Promise<T>): Promise<T> {
  begin(job);
  try {
    return await fn();
  } finally {
    end();
  }
}
