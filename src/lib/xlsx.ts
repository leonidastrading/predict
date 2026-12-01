import { inflateRawSync } from "node:zlib";

// A small read-only reader for .xlsx files (a zip of XML parts), enough for
// the public data files this tool reads: it finds a sheet by name and returns
// its rows as plain cell text, with shared strings resolved. No formulas are
// evaluated; the value the file stored for each cell is what is read.

interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  localOffset: number;
}

function entries(buf: Buffer): Map<string, ZipEntry> {
  // End of central directory: signature 0x06054b50, searched from the end.
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("not a zip file (no end of central directory)");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = new Map<string, ZipEntry>();
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("bad zip central directory");
    const method = buf.readUInt16LE(p + 10);
    const compressedSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString("utf8");
    out.set(name, { name, method, compressedSize, localOffset });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

function readEntry(buf: Buffer, e: ZipEntry): string {
  const p = e.localOffset;
  if (buf.readUInt32LE(p) !== 0x04034b50) throw new Error(`bad zip entry ${e.name}`);
  const start = p + 30 + buf.readUInt16LE(p + 26) + buf.readUInt16LE(p + 28);
  const data = buf.subarray(start, start + e.compressedSize);
  if (e.method === 0) return data.toString("utf8");
  if (e.method === 8) return inflateRawSync(data).toString("utf8");
  throw new Error(`zip method ${e.method} not supported (${e.name})`);
}

const decode = (s: string) =>
  s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&amp;/g, "&");

/** Column letters to a 0-based index: A -> 0, AB -> 27. */
export function colIndex(letters: string): number {
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

export interface Workbook {
  sheetNames: string[];
  /** Rows of a sheet as text cells (empty string for an empty cell). `tailBytes` reads only the end of a very large sheet. */
  rows(sheet: string, opts?: { tailBytes?: number }): string[][];
}

export function openXlsx(buf: Buffer): Workbook {
  const zip = entries(buf);
  const part = (name: string) => {
    const e = zip.get(name);
    if (!e) throw new Error(`missing part ${name}`);
    return readEntry(buf, e);
  };
  const wb = part("xl/workbook.xml");
  const rels = part("xl/_rels/workbook.xml.rels");
  const target = new Map<string, string>();
  for (const m of rels.matchAll(/<Relationship\b[^>]*>/g)) {
    const id = /\bId="([^"]+)"/.exec(m[0])?.[1];
    const t = /\bTarget="([^"]+)"/.exec(m[0])?.[1];
    if (id && t) target.set(id, t.startsWith("/") ? t.slice(1) : `xl/${t}`);
  }
  const sheets = new Map<string, string>();
  for (const m of wb.matchAll(/<sheet\b[^>]*>/g)) {
    const name = /\bname="([^"]+)"/.exec(m[0])?.[1];
    const rid = /\br:id="([^"]+)"/.exec(m[0])?.[1];
    if (name && rid && target.has(rid)) sheets.set(decode(name), target.get(rid)!);
  }
  let shared: string[] | null = null;
  const strings = () => {
    if (shared) return shared;
    shared = zip.has("xl/sharedStrings.xml")
      ? [...part("xl/sharedStrings.xml").matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) =>
          decode([...m[1]!.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((t) => t[1]).join("")),
        )
      : [];
    return shared;
  };
  return {
    sheetNames: [...sheets.keys()],
    rows(sheet, opts = {}) {
      const path = sheets.get(sheet);
      if (!path) throw new Error(`no sheet named "${sheet}"`);
      let xml = part(path);
      if (opts.tailBytes && xml.length > opts.tailBytes) {
        const cut = xml.indexOf("<row ", xml.length - opts.tailBytes);
        xml = cut > 0 ? xml.slice(cut) : xml;
      }
      const ss = strings();
      const out: string[][] = [];
      for (const r of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
        const row: string[] = [];
        for (const c of r[1]!.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
          const attrs = c[1]!;
          const ref = /\br="([A-Z]+)\d+"/.exec(attrs)?.[1];
          if (!ref) continue;
          const inner = c[2] ?? "";
          const v = /<v>([\s\S]*?)<\/v>/.exec(inner)?.[1];
          const type = /\bt="([^"]+)"/.exec(attrs)?.[1];
          let text = "";
          if (type === "s" && v !== undefined) text = ss[Number(v)] ?? "";
          else if (type === "inlineStr") text = decode([...inner.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((t) => t[1]).join(""));
          else if (v !== undefined) text = decode(v);
          row[colIndex(ref)] = text;
        }
        out.push(Array.from(row, (x) => x ?? ""));
      }
      return out;
    },
  };
}

/** Excel's day number (1900 system) to a YYYY-MM-DD date. */
export function excelDay(n: number): string {
  return new Date(Date.UTC(1899, 11, 30) + Math.round(n) * 86_400_000).toISOString().slice(0, 10);
}
