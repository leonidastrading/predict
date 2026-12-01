// Read-only HTTP for venue and data APIs. GET only: this module cannot send
// any other method, so no code path here can place, change or cancel an order.

export class HttpError extends Error {
  constructor(
    public status: number,
    public url: string,
    body: string,
  ) {
    super(`HTTP ${status} from ${redactUrl(url)}: ${body.slice(0, 300)}`);
  }
}

export class OutOfTime extends Error {
  constructor() {
    super("time budget used up");
  }
}

function redactUrl(u: string): string {
  try {
    const x = new URL(u);
    return `${x.origin}${x.pathname}`;
  } catch {
    return "url";
  }
}

export interface GetOptions {
  headers?: Record<string, string>;
  timeoutMs?: number;
  retries?: number;
  /** Absolute epoch ms after which no new attempt starts. */
  deadline?: number;
  /** Called on each retry so the caller can count or log it. */
  onRetry?: (info: { status: number | null; attempt: number; waitMs: number }) => void;
  /** Called with the response headers of a successful read (for quota headers). */
  onHeaders?: (headers: Headers) => void;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function getJson<T = unknown>(url: string, opts: GetOptions = {}): Promise<T> {
  return get(url, opts, "application/json", (res) => res.json() as Promise<T>);
}

/** The same read-only GET for sources that publish text (CSV, RSS, plain text). */
export async function getText(url: string, opts: GetOptions = {}): Promise<string> {
  return get(url, opts, "text/plain, text/csv, application/rss+xml, application/xml, text/xml, */*", (res) => res.text());
}

/** The same read-only GET for binary files (spreadsheets). */
export async function getBuffer(url: string, opts: GetOptions = {}): Promise<Buffer> {
  return get(url, { timeoutMs: 45_000, ...opts }, "*/*", async (res) => Buffer.from(await res.arrayBuffer()));
}

async function get<T>(url: string, opts: GetOptions, accept: string, read: (res: Response) => Promise<T>): Promise<T> {
  const retries = opts.retries ?? 3;
  let attempt = 0;
  for (;;) {
    if (opts.deadline && Date.now() > opts.deadline) throw new OutOfTime();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 15_000);
    let status: number | null = null;
    try {
      const res = await fetch(url, {
        method: "GET",
        headers: { accept, "user-agent": "predict-paper-scout/0.1", ...opts.headers },
        signal: ctrl.signal,
        cache: "no-store",
      });
      status = res.status;
      if (res.ok) {
        opts.onHeaders?.(res.headers);
        return await read(res);
      }
      const body = await res.text().catch(() => "");
      const retryable = res.status === 429 || res.status >= 500;
      if (!retryable || attempt >= retries) throw new HttpError(res.status, url, body);
    } catch (e) {
      if (e instanceof HttpError) throw e;
      if (attempt >= retries) throw e instanceof Error ? e : new Error(String(e));
    } finally {
      clearTimeout(timer);
    }
    attempt += 1;
    const waitMs = Math.min(8000, 500 * 2 ** attempt) + Math.floor(Math.random() * 250);
    if (opts.deadline && Date.now() + waitMs > opts.deadline) throw new OutOfTime();
    opts.onRetry?.({ status, attempt, waitMs });
    await sleep(waitMs);
  }
}
