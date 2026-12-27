// Files Claude sends with SendUserFile: the chat item they become, and serving them from outside the session's folder,
// through a scratch lofiwave (its own HOME, data dir and port) reading a transcript.
import { test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { crc32 } from "node:zlib";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { activeChain, ingest, project, type Rec } from "../src/chat/claude";
import { byteRange } from "../src/chat/files";
import { readDoc } from "../src/chat/office";

const ROOT = resolve(import.meta.dir, ".."), TOKEN = "test-token-files", SID = "11111111-2222-4333-8444-555555555555";
let tmp = "", out = "", base = "", server: Bun.Subprocess | null = null;

/** A zip with its files stored, not compressed. */
function zip(files: Record<string, string>): Buffer {
  const locals: Buffer[] = [], central: Buffer[] = [];
  let at = 0;
  for (const [name, text] of Object.entries(files)) {
    const n = Buffer.from(name), d = Buffer.from(text), l = Buffer.alloc(30), c = Buffer.alloc(46);
    l.writeUInt32LE(0x04034b50, 0); l.writeUInt32LE(crc32(d), 14); l.writeUInt32LE(d.length, 18); l.writeUInt32LE(d.length, 22); l.writeUInt16LE(n.length, 26);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt32LE(crc32(d), 16); c.writeUInt32LE(d.length, 20); c.writeUInt32LE(d.length, 24); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(at, 42);
    locals.push(l, n, d); central.push(c, n); at += 30 + n.length + d.length;
  }
  const dir = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 10); end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(at, 16);
  return Buffer.concat([...locals, dir, end]);
}

const line = (uuid: string, parentUuid: string | null, type: string, content: any, more = {}) => ({ uuid, parentUuid, type, timestamp: "2026-12-26T10:00:00.000Z", message: { role: type, content }, ...more });
const send = (id: string, parent: string | null, files: string[], result: any, isError = false) => [
  line(`${id}-use`, parent, "assistant", [{ type: "tool_use", id, name: "SendUserFile", input: { files, caption: "Here", status: "normal", display: "render" } }]),
  line(`${id}-res`, `${id}-use`, "user", [{ type: "tool_result", tool_use_id: id, content: "x", is_error: isError }], { toolUseResult: result }),
];
const itemsOf = (lines: any[]) => {
  const by = new Map<string, Rec>(), order: string[] = [];
  lines.forEach((l, i) => { const r = ingest(l, { offset: i, length: 1 }); if (r) { by.set(r.uuid, r); order.push(r.uuid); } });
  return project(activeChain(by, order)) as any[];
};

test("SendUserFile becomes a files item, with the resolved paths once it has answered", () => {
  const lines = send("t1", null, ["a.png"], { attachments: [{ path: "/w/a.png", size: 12, isImage: true }] });
  expect(itemsOf(lines.slice(0, 1))[0]).toMatchObject({ kind: "files", status: "running", files: [{ path: "a.png" }], caption: "Here", display: "render" });
  expect(itemsOf(lines)[0]).toMatchObject({ kind: "files", status: "completed", files: [{ path: "/w/a.png", size: 12 }] });
  expect(itemsOf(send("t2", null, ["a.png"], "Error: no such file", true))[0]).toMatchObject({ kind: "files", status: "failed", files: [{ path: "a.png" }] });
});

test("byte ranges", () => {
  expect(byteRange("bytes=0-1", 10)).toEqual([0, 1]);
  expect(byteRange("bytes=4-", 10)).toEqual([4, 9]);
  expect(byteRange("bytes=-3", 10)).toEqual([7, 9]);
  expect(byteRange("bytes=5-99", 10)).toEqual([5, 9]);
  expect(byteRange("bytes=10-", 10)).toBe("bad");
  expect(byteRange(null, 10)).toBeNull();
});

const REL = (id: string, target: string) => `<Relationships><Relationship Id="${id}" Target="${target}"/></Relationships>`;
const XLSX = {
  "xl/workbook.xml": `<workbook><sheets><sheet name="Q1 &amp; Q2" sheetId="1" r:id="r1"/></sheets></workbook>`,
  "xl/_rels/workbook.xml.rels": REL("r1", "worksheets/sheet1.xml"),
  "xl/sharedStrings.xml": `<sst><si><t>Name</t></si><si><r><t>A</t></r><r><t xml:space="preserve"> b</t></r></si></sst>`,
  "xl/styles.xml": `<styleSheet><cellXfs><xf numFmtId="0"/><xf numFmtId="14" xfId="0"/></cellXfs></styleSheet>`,
  "xl/worksheets/sheet1.xml": `<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row><row r="3"><c r="A3" s="1"/><c r="B3" s="1" t="n"><v>46382</v></c><c r="C3"><f>1+1</f><v>0.30000000000000004</v></c></row></sheetData></worksheet>`,
};

test("office files are read as sheets and text", () => {
  expect(readDoc(zip(XLSX), ".xlsx")).toEqual({ kind: "sheets", sheets: [{ name: "Q1 & Q2", rows: [["Name", "", "A b"], [], ["", "2026-12-26", "0.3"]] }] });
  const docx = zip({ "word/document.xml": `<w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Hi</w:t></w:r></w:p><w:p w:rsidR="1"/><w:p><w:pPr><w:numPr></w:numPr></w:pPr><w:r><w:t>one</w:t></w:r></w:p><w:p><w:r><w:t>a</w:t><w:br/><w:t>b &lt;i&gt;</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>x</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body>` });
  expect(readDoc(docx, ".docx")).toMatchObject({ blocks: [{ t: "h", level: 1, text: "Hi" }, { t: "li", text: "one" }, { t: "p", text: "a\nb <i>" }, { t: "table", rows: [["x"]] }] });
  const pptx = zip({ "ppt/presentation.xml": `<p:sldIdLst><p:sldId id="256" r:id="r9"/></p:sldIdLst>`, "ppt/_rels/presentation.xml.rels": REL("r9", "slides/slide7.xml"),
    "ppt/slides/slide7.xml": `<p:sp><p:ph type="title"/><a:p><a:r><a:t>Top</a:t></a:r></a:p></p:sp><p:sp><a:p><a:r><a:t>body</a:t></a:r></a:p></p:sp>` });
  expect(readDoc(pptx, ".pptx")).toMatchObject({ blocks: [{ text: "Slide 1" }, { t: "h", text: "Top" }, { t: "p", text: "body" }] });
  expect(readDoc(zip({ "a/b.txt": "hey" }), ".zip")).toEqual({ kind: "zip", total: 1, entries: [{ name: "a/b.txt", size: 3 }] });
  expect(() => readDoc(Buffer.from("not a zip at all, really"), ".docx")).toThrow();
});

const get = (path: string, q: Record<string, string> = {}, headers = {}) => fetch(`${base}/api/sessions/${SID}/chat/file?${new URLSearchParams({ path, ...q })}`, { headers: { authorization: `Bearer ${TOKEN}`, ...headers } });

beforeAll(async () => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "lofiwave-sent-")));
  out = join(tmp, "elsewhere"); // outside the session's folder and HOME
  const proj = join(tmp, "home", ".claude", "projects", "-w"), work = join(tmp, "work");
  for (const d of [out, proj, work, join(tmp, "data")]) mkdirSync(d, { recursive: true });
  const f = (n: string, body: string | Buffer) => { writeFileSync(join(out, n), body); return join(out, n); };
  f("private.txt", "no"); symlinkSync(join(out, "private.txt"), join(out, "link.txt"));
  const sent = [f("clip.mp4", "0123456789"), f("pic.svg", "<svg/>"), f("page.html", "<b>hi</b>"), f("big.log", "x".repeat(1024 * 1024 + 5)), f("book.xlsx", zip(XLSX)), f("bad.docx", "nope"), join(out, "link.txt")];
  const failed = f("failed.txt", "no");
  const lines = [line("u1", null, "user", "send it", { cwd: work }), ...send("t1", "u1", sent, { attachments: sent.map((path) => ({ path, size: 1 })) }), ...send("t2", "t1-res", [failed], "Error", true)];
  writeFileSync(join(proj, `${SID}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  const port = 20000 + Math.floor(Math.random() * 20000);
  base = `http://127.0.0.1:${port}`;
  const env: Record<string, string> = { ...process.env as Record<string, string>, HOME: join(tmp, "home"), DATA_DIR: join(tmp, "data"), TMUX_TMPDIR: tmp, PORT: String(port), HOST: "127.0.0.1", AUTH_TOKEN: TOKEN, OPEN_TERMINAL: "none", PASSWORD: "" };
  delete env.TMUX; delete env.TMUX_PANE; delete env.CLAUDE_CONFIG_DIR;
  server = Bun.spawn(["bun", "run", join(ROOT, "src", "server.ts")], { cwd: ROOT, env, stdout: "ignore", stderr: "inherit" });
  for (let i = 0; i < 80; i++) { if (await fetch(`${base}/api/health`, { headers: { authorization: `Bearer ${TOKEN}` } }).then((r) => r.ok, () => false)) return; await Bun.sleep(250); }
  throw new Error("the server didn't start");
}, 30_000);
afterAll(async () => { server?.kill(); await server?.exited; if (tmp) rmSync(tmp, { recursive: true, force: true }); });

test("only the files that were sent are served from outside the session's folder", async () => {
  expect((await get(join(out, "page.html"))).status).toBe(200);
  expect((await get(join(out, "private.txt"))).status).toBe(403);
  expect((await get(join(out, "failed.txt"))).status).toBe(403); // the send didn't go through
  expect((await get(join(out, "link.txt"))).status).toBe(403); // a link put in a sent file's place
  expect((await get(join(out, "gone.txt"), { stat: "1" })).status).toBe(404);
});

test("media is served in ranges; HTML is never served raw", async () => {
  const r = await get(join(out, "clip.mp4"), { raw: "1" }, { range: "bytes=2-4" });
  expect([r.status, r.headers.get("content-range"), r.headers.get("content-type"), await r.text()]).toEqual([206, "bytes 2-4/10", "video/mp4", "234"]);
  expect((await get(join(out, "clip.mp4"), { raw: "1" }, { range: "bytes=50-" })).status).toBe(416);
  expect((await get(join(out, "page.html"), { raw: "1" })).status).toBe(415);
  const csp = (await get(join(out, "pic.svg"), { raw: "1" })).headers.get("content-security-policy");
  expect(csp).toContain("sandbox"); expect(csp).toContain("frame-ancestors 'none'");
});

test("what the panel gets: long text cut, office files read, damaged ones as binary", async () => {
  const log: any = await (await get(join(out, "big.log"))).json();
  expect([log.truncated, log.text.length]).toEqual([true, 1024 * 1024]);
  expect((await (await get(join(out, "book.xlsx"))).json() as any).doc.sheets[0].name).toBe("Q1 & Q2");
  expect(await (await get(join(out, "bad.docx"))).json()).toMatchObject({ binary: true });
  expect(await (await get(join(out, "big.log"), { stat: "1" })).json()).toMatchObject({ size: 1024 * 1024 + 5 });
});
