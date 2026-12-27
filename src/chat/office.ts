/**
 * What's in a zip, Word, Excel or PowerPoint file, as plain data the files panel can draw: enough to read it without
 * downloading it, not a faithful rendering (no styles, charts or pictures). Read in-process: these formats are zips of XML.
 */
import { inflateRawSync } from "node:zlib";

export type Block = { t: "h" | "p" | "li"; text: string; level?: number } | { t: "table"; rows: string[][] };
export type Doc =
  | { kind: "sheets"; sheets: { name: string; rows: string[][]; truncated?: boolean }[] }
  | { kind: "blocks"; blocks: Block[]; truncated?: boolean }
  | { kind: "zip"; entries: { name: string; size: number }[]; total: number };

const MAX_ROWS = 1000, MAX_COLS = 100, MAX_SHEETS = 30, MAX_BLOCKS = 3000, MAX_ENTRIES = 1000;
/** One unpacked part, at most: a small zip can unpack to gigabytes. */
const MAX_PART = 32 * 1024 * 1024;

type Entry = { name: string; size: number; csize: number; method: number; at: number };

/** The zip's central directory (it's at the end of the file). Throws if this isn't a zip we can read. */
function entriesOf(buf: Buffer): Entry[] {
  let end = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) if (buf.readUInt32LE(i) === 0x06054b50) { end = i; break; }
  if (end < 0) throw new Error("not a zip file");
  const out: Entry[] = [];
  let p = buf.readUInt32LE(end + 16);
  for (let n = buf.readUInt16LE(end + 10); n > 0 && p + 46 <= buf.length && buf.readUInt32LE(p) === 0x02014b50; n--) {
    const len = buf.readUInt16LE(p + 28);
    out.push({ name: buf.toString("utf8", p + 46, p + 46 + len), method: buf.readUInt16LE(p + 10), csize: buf.readUInt32LE(p + 20), size: buf.readUInt32LE(p + 24), at: buf.readUInt32LE(p + 42) });
    p += 46 + len + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
  }
  return out;
}

function part(buf: Buffer, entries: Entry[], name: string): string {
  const e = entries.find((x) => x.name === name);
  if (!e) return "";
  const from = e.at + 30 + buf.readUInt16LE(e.at + 26) + buf.readUInt16LE(e.at + 28);
  const data = buf.subarray(from, from + e.csize);
  if (e.method === 0) return data.toString("utf8");
  if (e.method !== 8) throw new Error("packed in a way this can't read");
  return inflateRawSync(data, { maxOutputLength: MAX_PART }).toString("utf8");
}

const unxml = (s: string) => s.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(lt|gt|quot|apos|amp));/gi, (all, hex, dec, name) => {
  if (name) return ({ lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" } as Record<string, string>)[name.toLowerCase()];
  const n = hex ? parseInt(hex, 16) : Number(dec);
  return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : all;
});
const attr = (tag: string, name: string) => unxml(new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(tag)?.[1] ?? "");

/** The text of a paragraph's runs; `ns` is "w" (Word) or "a" (PowerPoint). */
function runs(xml: string, ns: string): string {
  let out = "";
  for (const m of xml.matchAll(new RegExp(`<${ns}:t(?:\\s[^>]*)?>([^<]*)</${ns}:t>|<${ns}:(tab|br|cr)(?:\\s[^>]*)?/>`, "g"))) out += m[1] !== undefined ? unxml(m[1]) : m[2] === "tab" ? "\t" : "\n";
  return out.trim();
}
const paragraphs = (xml: string, ns: string) => [...xml.matchAll(new RegExp(`<${ns}:p(?:\\s[^>]*[^/])?>[\\s\\S]*?</${ns}:p>`, "g"))].map((m) => m[0]);
const tableRows = (xml: string, ns: string) => [...xml.matchAll(new RegExp(`<${ns}:tr(?:\\s[^>]*)?>[\\s\\S]*?</${ns}:tr>`, "g"))].slice(0, MAX_ROWS)
  .map((r) => [...r[0].matchAll(new RegExp(`<${ns}:tc(?:\\s[^>]*)?>[\\s\\S]*?</${ns}:tc>`, "g"))].slice(0, MAX_COLS).map((c) => paragraphs(c[0], ns).map((p) => runs(p, ns)).join("\n")));

function word(buf: Buffer, es: Entry[]): Doc {
  const blocks: Block[] = [];
  const xml = part(buf, es, "word/document.xml");
  if (!xml) throw new Error("not a Word document");
  for (const m of xml.matchAll(/<w:tbl>[\s\S]*?<\/w:tbl>|<w:p(?:\s[^>]*[^/])?>[\s\S]*?<\/w:p>/g)) {
    if (m[0].startsWith("<w:tbl>")) { blocks.push({ t: "table", rows: tableRows(m[0], "w") }); continue; }
    const text = runs(m[0], "w");
    if (!text) continue;
    const style = /<w:pStyle w:val="([^"]*)"/.exec(m[0])?.[1] ?? "";
    const level = /^title$/i.test(style) ? 1 : Number(/^heading\s?(\d)/i.exec(style)?.[1] ?? 0);
    blocks.push(level ? { t: "h", level, text } : { t: m[0].includes("<w:numPr>") || /^List/.test(style) ? "li" : "p", text });
  }
  return { kind: "blocks", blocks: blocks.slice(0, MAX_BLOCKS), truncated: blocks.length > MAX_BLOCKS };
}

function slides(buf: Buffer, es: Entry[]): Doc {
  // Slide order is the presentation's list, through its relationships; the file numbers are only creation order.
  const rels = relsOf(part(buf, es, "ppt/_rels/presentation.xml.rels"), "ppt");
  const names = [...part(buf, es, "ppt/presentation.xml").matchAll(/<p:sldId\s([^>]*)>/g)].map((m) => rels.get(attr(m[1], "r:id")) ?? "").filter(Boolean);
  if (!names.length) throw new Error("no slides found");
  const blocks: Block[] = [];
  names.forEach((name, i) => {
    blocks.push({ t: "h", level: 2, text: `Slide ${i + 1}` });
    for (const m of part(buf, es, name).matchAll(/<a:tbl>[\s\S]*?<\/a:tbl>|<p:sp>[\s\S]*?<\/p:sp>|<p:sp\s[\s\S]*?<\/p:sp>/g)) {
      if (m[0].startsWith("<a:tbl>")) { blocks.push({ t: "table", rows: tableRows(m[0], "a") }); continue; }
      const title = /<p:ph[^>]*type="(?:title|ctrTitle)"/.test(m[0]);
      for (const p of paragraphs(m[0], "a")) { const text = runs(p, "a"); if (text) blocks.push(title ? { t: "h", level: 3, text } : { t: "p", text }); }
    }
  });
  return { kind: "blocks", blocks: blocks.slice(0, MAX_BLOCKS), truncated: blocks.length > MAX_BLOCKS };
}

/** Relationship id → part name. Targets are relative to `dir`, or absolute from the zip's root. */
function relsOf(xml: string, dir: string): Map<string, string> {
  return new Map([...xml.matchAll(/<Relationship\s([^>]*)>/g)].map((m) => { const t = attr(m[1], "Target"); return [attr(m[1], "Id"), t.startsWith("/") ? t.slice(1) : `${dir}/${t}`]; }));
}

/** Which cell styles are dates (dates are stored as day numbers, and only the style says so): style index → has a time. */
function dateStyles(xml: string): Map<number, boolean> {
  const custom = new Map([...xml.matchAll(/<numFmt\s([^>]*)>/g)].map((m) => [Number(attr(m[1], "numFmtId")), attr(m[1], "formatCode").replace(/"[^"]*"|\[[^\]]*\]|\\./g, "")]));
  const out = new Map<number, boolean>();
  [...(/<cellXfs[\s\S]*?<\/cellXfs>/.exec(xml)?.[0] ?? "").matchAll(/<xf\s([^>]*)>/g)].forEach((m, i) => {
    const id = Number(attr(m[1], "numFmtId")), f = custom.get(id);
    if (f !== undefined ? /[yd]/i.test(f) : (id >= 14 && id <= 17) || id === 22) out.set(i, f !== undefined ? /h/i.test(f) : id === 22);
  });
  return out;
}

function sheets(buf: Buffer, es: Entry[]): Doc {
  const book = part(buf, es, "xl/workbook.xml");
  if (!book) throw new Error("not an Excel workbook");
  const rels = relsOf(part(buf, es, "xl/_rels/workbook.xml.rels"), "xl");
  const richText = (x: string) => [...x.replace(/<rPh[\s\S]*?<\/rPh>/g, "").matchAll(/<t(?:\s[^>]*)?>([^<]*)<\/t>/g)].map((m) => unxml(m[1])).join("");
  const shared = [...part(buf, es, "xl/sharedStrings.xml").matchAll(/<si>([\s\S]*?)<\/si>|<si\/>/g)].map((m) => richText(m[1] ?? ""));
  const dates = dateStyles(part(buf, es, "xl/styles.xml"));
  const epoch = /date1904="(?:1|true)"/.test(book) ? 24107 : 25569; // the day number of 1970-01-01
  const value = (a: string, inner: string) => {
    const t = attr(a, "t"), v = unxml(/<v(?:\s[^>]*)?>([^<]*)<\/v>/.exec(inner)?.[1] ?? "");
    if (t === "s") return shared[Number(v)] ?? "";
    if (t === "inlineStr") return richText(inner);
    if (t === "b") return v === "1" ? "TRUE" : "FALSE";
    if ((t && t !== "n") || !v) return v;
    const n = Number(v), withTime = dates.get(Number(attr(a, "s") || 0));
    if (withTime !== undefined && n >= 1 && n < 2958466) return new Date(Math.round((n - epoch) * 86400) * 1000).toISOString().slice(0, withTime ? 16 : 10).replace("T", " ");
    return String(Number(n.toPrecision(15))); // 0.30000000000000004 is stored that way; Excel shows 0.3
  };
  const out = [...book.matchAll(/<sheet\s([^>]*)>/g)].slice(0, MAX_SHEETS).map((m) => {
    const rows: string[][] = [];
    let truncated = false;
    for (const r of part(buf, es, rels.get(attr(m[1], "r:id")) ?? "").matchAll(/<row(\s[^>]*[^/])?>([\s\S]*?)<\/row>/g)) {
      const at = (Number(attr(r[1] ?? "", "r")) || rows.length + 1) - 1;
      if (at >= MAX_ROWS) { truncated = true; break; }
      while (rows.length < at) rows.push([]);
      const cells: string[] = [];
      for (const c of r[2].matchAll(/<c(\s[^>]*?)?(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const ref = /^[A-Z]+/.exec(attr(c[1] ?? "", "r"))?.[0];
        const col = ref ? [...ref].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1 : cells.length;
        if (col >= MAX_COLS) { truncated = true; break; }
        while (cells.length < col) cells.push("");
        cells[col] = value(c[1] ?? "", c[2] ?? "");
      }
      rows.push(cells);
    }
    return { name: attr(m[1], "name"), rows, ...(truncated ? { truncated } : {}) };
  });
  return { kind: "sheets", sheets: out };
}

/** `ext` with its dot, lower case. Throws when the file isn't what its name says. */
export function readDoc(buf: Buffer, ext: string): Doc {
  const es = entriesOf(buf);
  if (ext === ".docx") return word(buf, es);
  if (ext === ".pptx") return slides(buf, es);
  if (ext === ".xlsx" || ext === ".xlsm") return sheets(buf, es);
  return { kind: "zip", entries: es.slice(0, MAX_ENTRIES).map(({ name, size }) => ({ name, size })), total: es.length };
}
export const DOC_EXTS = new Set([".docx", ".pptx", ".xlsx", ".xlsm", ".zip"]);
