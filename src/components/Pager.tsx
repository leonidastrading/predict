import Link from "next/link";
import { pageHref, pageLinks, type PageInfo } from "@/lib/paging";

export function Pager({ info, base, params }: { info: PageInfo; base: string; params: Record<string, string> }) {
  if (info.pages <= 1) return null;
  const href = (p: number) => pageHref(base, params, p);
  return (
    <nav className="pager small" aria-label="Pages">
      {info.page > 1 ? <Link href={href(info.page - 1)}>← Newer</Link> : <span className="muted">← Newer</span>}
      {pageLinks(info.page, info.pages).map((p, i) =>
        p === null ? (
          <span key={`gap${i}`} className="muted">
            …
          </span>
        ) : p === info.page ? (
          <strong key={p} aria-current="page">
            {p}
          </strong>
        ) : (
          <Link key={p} href={href(p)}>
            {p}
          </Link>
        ),
      )}
      {info.page < info.pages ? <Link href={href(info.page + 1)}>Older →</Link> : <span className="muted">Older →</span>}
    </nav>
  );
}
