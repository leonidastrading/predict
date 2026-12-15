// Page arithmetic for long tables: which rows to show and where the links go.

export interface PageInfo {
  page: number;
  pages: number;
  from: number; // first row shown, counting from 1 (0 when there are none)
  to: number; // last row shown
  total: number;
}

/** Pure: the page asked for, kept inside the pages that exist. */
export function pageOf(total: number, asked: string | undefined, size: number): PageInfo {
  const pages = Math.max(1, Math.ceil(total / size));
  const n = Number.parseInt(asked ?? "", 10);
  const page = Number.isFinite(n) ? Math.min(Math.max(1, n), pages) : 1;
  const from = total === 0 ? 0 : (page - 1) * size + 1;
  const to = Math.min(total, page * size);
  return { page, pages, from, to, total };
}

/** Pure: the page numbers to link, with null for a gap ("…"). */
export function pageLinks(page: number, pages: number): (number | null)[] {
  const want = new Set([1, pages, page - 2, page - 1, page, page + 1, page + 2].filter((p) => p >= 1 && p <= pages));
  const sorted = [...want].sort((a, b) => a - b);
  const out: (number | null)[] = [];
  for (const p of sorted) {
    const last = out[out.length - 1];
    if (typeof last === "number" && p - last > 1) out.push(null);
    out.push(p);
  }
  return out;
}

/** A link to another page, keeping the other filters. */
export function pageHref(base: string, params: Record<string, string>, page: number): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v) q.set(k, v);
  if (page > 1) q.set("page", String(page));
  const s = q.toString();
  return s ? `${base}?${s}` : base;
}
