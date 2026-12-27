/**
 * The chat view's files panel (see docs/rendered-view.md, "Files panel"): a file the session mentions or edited, read
 * from disk as it is now, and which of the paths in Claude's text exist (so only those become links).
 *
 * Only files inside the session's cwd or the home directory are served, plus the exact files Claude sent the person with
 * SendUserFile, wherever they are (its scratchpad is under /tmp). Paths are resolved with realpath first, so
 * a symlink can't point out of them.
 */
import { closeSync, lstatSync, openSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, resolve, sep } from "node:path";
import { ApiError } from "../runner";
import type { Item } from "./claude";
import { DOC_EXTS, readDoc } from "./office";
import { resolveMentions, type Resolved } from "./resolve";

/** Text past this is cut (`truncated`): the panel is for reading what Claude wrote, not for browsing logs. */
const MAX_BYTES = 1024 * 1024;
/** Office files and zips are read whole to preview them; bigger ones are download only. */
const MAX_DOC_BYTES = 30 * 1024 * 1024;
const MAX_PATHS = 300;

const IMAGES: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml",
  ".avif": "image/avif", ".bmp": "image/bmp", ".ico": "image/x-icon", ".heic": "image/heic", ".tif": "image/tiff", ".tiff": "image/tiff",
};
/** Also served raw, for the browser's own players and PDF viewer. Never HTML: raw files are on this origin. */
const MEDIA: Record<string, string> = {
  ".mp4": "video/mp4", ".m4v": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm", ".ogv": "video/ogg",
  ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".aac": "audio/aac", ".wav": "audio/wav", ".ogg": "audio/ogg", ".oga": "audio/ogg", ".opus": "audio/ogg", ".flac": "audio/flac",
  ".pdf": "application/pdf",
};

const realOrNull = (p: string) => { try { return realpathSync(p); } catch { return null; } };

/** The folders a session's files may come from: its cwd ("/" doesn't count) and the home directory. */
function roots(cwd: string): string[] {
  return [cwd && cwd !== "/" ? cwd : "", homedir()].filter(Boolean).map(realOrNull).filter((r): r is string => Boolean(r) && r !== "/");
}

const inside = (real: string, rs: string[]) => rs.some((r) => real === r || real.startsWith(r + sep));

/** A path as Claude wrote it: absolute, relative to the cwd, or ~/…. */
const absolute = (cwd: string, p: string) => p === "~" || p.startsWith("~/") ? homedir() + p.slice(1) : isAbsolute(p) ? resolve(p) : resolve(cwd || homedir(), p);

/** A path → its absolute and real forms, or null if it's missing or outside the roots. */
function locate(cwd: string, p: string, rs = roots(cwd)): { abs: string; real: string } | null {
  if (!p || p.length > 4096 || p.includes("\0")) return null;
  const abs = absolute(cwd, p);
  const real = realOrNull(abs);
  return real && inside(real, rs) ? { abs, real } : null;
}

/**
 * Did Claude send this very path to the person, successfully? A link there now is refused: /tmp is shared on some
 * machines, and another user could have put it in a removed file's place.
 */
function wasSent(cwd: string, abs: string, items: Item[]): boolean {
  if (!items.some((it) => it.kind === "files" && it.status === "completed" && it.files.some((f) => absolute(cwd, f.path) === abs))) return false;
  try { return !lstatSync(abs).isSymbolicLink(); } catch { return false; }
}

/** A Range header → [first, last] byte, null to send everything (no range, or several), "bad" when it's past the end. */
export function byteRange(h: string | null | undefined, size: number): [number, number] | null | "bad" {
  const m = /^bytes=(\d*)-(\d*)$/.exec(h ?? "");
  if (!m || (!m[1] && !m[2])) return null;
  const from = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
  const to = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  return from > to ? "bad" : [from, to];
}

/**
 * GET …/chat/file?path=: the file as it is on disk now, as {path, size, mtime, text} (or `binary`/`image` instead of
 * text, or `doc`: what's in an office file or a zip, see ./office.ts). With raw=1, the bytes of an image, video, audio
 * file or PDF (with ranges, which players seek with). With download=1, any file's bytes as an attachment, whatever its
 * size or type. With stat=1 only {path, size, mtime}, for the cards of sent files. `items` is the conversation, asked
 * for only when a path is outside the roots: the files sent in it may be served.
 */
export function chatFile(cwd: string, path: string, o: { raw?: boolean; download?: boolean; stat?: boolean; range?: string | null; items?: () => Item[] } = {}): Response {
  if (!path || path.includes("\0")) throw new ApiError(400, "path is required");
  const abs = absolute(cwd, path);
  const real = realOrNull(abs);
  if (!real) throw new ApiError(404, `no such file: ${abs}`);
  if (!inside(real, roots(cwd)) && !wasSent(cwd, abs, o.items?.() ?? [])) throw new ApiError(403, "only files in the session's folder or your home directory can be shown");
  const st = statSync(real);
  if (st.isDirectory()) throw new ApiError(400, `${abs} is a folder`);
  if (!st.isFile()) throw new ApiError(400, `${abs} is not a regular file`);
  if (o.stat) return Response.json({ path: abs, size: st.size, mtime: st.mtimeMs });
  if (o.download) {
    const name = basename(abs);
    return new Response(Bun.file(real), { headers: {
      "content-type": "application/octet-stream", "cache-control": "private, no-cache", "x-content-type-options": "nosniff",
      "content-disposition": `attachment; filename="${name.replace(/[^\x20-\x7e]|["\\]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(name).replace(/'/g, "%27")}`,
    } });
  }
  const ext = extname(abs).toLowerCase(), mime = IMAGES[ext] ?? MEDIA[ext];
  if (o.raw) {
    if (!mime) throw new ApiError(415, "only images, video, audio and PDFs are served raw");
    // An SVG opened on its own is a document: keep any script in it from running on this origin.
    const headers: Record<string, string> = {
      "content-type": mime, "cache-control": "private, no-cache", "x-content-type-options": "nosniff", "accept-ranges": "bytes",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox",
    };
    const r = byteRange(o.range, st.size);
    if (r === "bad") return new Response(null, { status: 416, headers: { ...headers, "content-range": `bytes */${st.size}` } });
    if (!r) return new Response(Bun.file(real), { headers });
    return new Response(Bun.file(real).slice(r[0], r[1] + 1), { status: 206, headers: { ...headers, "content-range": `bytes ${r[0]}-${r[1]}/${st.size}`, "content-length": String(r[1] - r[0] + 1) } });
  }
  const out: Record<string, unknown> = { path: abs, size: st.size, mtime: st.mtimeMs };
  if (IMAGES[ext]) out.image = true;
  else if (mime) out.binary = true;
  else if (DOC_EXTS.has(ext) && st.size <= MAX_DOC_BYTES) {
    try { out.doc = readDoc(readFileSync(real), ext); } catch { out.binary = true; } // damaged, encrypted, or not what its name says
  } else {
    const buf = Buffer.alloc(Math.min(st.size, MAX_BYTES));
    const fd = openSync(real, "r");
    try { readSync(fd, buf, 0, buf.length, 0); } finally { closeSync(fd); }
    if (buf.subarray(0, 8000).includes(0)) out.binary = true;
    else { out.text = buf.toString("utf8"); if (st.size > buf.length) out.truncated = true; }
  }
  return Response.json(out);
}

/** Shortened paths already resolved, per session: a render doesn't search the repos again for the same mention. */
const resolvedCache = new Map<string, { at: number; value: Resolved | null }>();
const RESOLVED_TTL_MS = 10 * 60_000;

/**
 * POST …/chat/paths {paths}: which of them are files we'd show, as {files: {<as given>: <absolute path>}}. A path that
 * isn't a file as written may still be one Claude shortened (`chat.js` for public/chat.js): those are resolved from
 * the session's context (see ./resolve.ts) and also listed in `resolved: {<as given>: {via}}`.
 */
export async function chatPaths(cwd: string, paths: string[], items: Item[] = [], session = cwd):
  Promise<{ files: Record<string, string>; resolved: Record<string, { via: string }> }> {
  if (paths.length > MAX_PATHS) throw new ApiError(400, `at most ${MAX_PATHS} paths at a time`);
  const rs = roots(cwd);
  const files: Record<string, string> = {};
  const resolved: Record<string, { via: string }> = {};
  const misses: string[] = [];
  for (const p of new Set(paths)) {
    const at = locate(cwd, p, rs);
    try { if (at && statSync(at.real).isFile()) { files[p] = at.abs; continue; } } catch { /* gone in between */ }
    const hit = resolvedCache.get(`${session}\0${p}`);
    if (hit && Date.now() - hit.at < RESOLVED_TTL_MS) { if (hit.value) { files[p] = hit.value.abs; resolved[p] = { via: hit.value.via }; } }
    else misses.push(p);
  }
  if (misses.length) {
    if (resolvedCache.size > 5000) for (const [k, v] of resolvedCache) if (Date.now() - v.at >= RESOLVED_TTL_MS) resolvedCache.delete(k);
    const got = await resolveMentions({ cwd, mentions: misses, items, allowed: (real) => inside(real, rs) });
    for (const p of misses) {
      const r = got[p] ?? null;
      resolvedCache.set(`${session}\0${p}`, { at: Date.now(), value: r });
      if (r) { files[p] = r.abs; resolved[p] = { via: r.via }; }
    }
  }
  return { files, resolved };
}
