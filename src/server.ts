import type { ServerWebSocket } from "bun";
import { join, dirname, basename } from "node:path";
import { readdirSync, existsSync, statSync } from "node:fs";
import { hostname, homedir } from "node:os";
import { config } from "./config";
import { db, now, hydrate, type ProcessTypeRow, type WorkflowRow, type RunRow, type SessionRow, type ApiKeyRow, type TargetRow, type ConfigRow } from "./db";
import { getTarget, parseTargetConfig, checkTarget, TargetError, TARGET_KINDS } from "./targets";
import { parseConfig, configOut, rowToConfig, dockerStatus, ConfigError } from "./configs";
import { listPresets, getPreset, savePreset, deletePreset, presetNames, defaultPresets, defaultView, remoteControlDefault, presetInstructions, PresetError } from "./presets";
import { listOsProcesses, cwdsOf, killTree, type OsProcess } from "./procs";
import { ApiError, startRun, awake, sleepRun, wakeRun, killRun, restartRun, getRun, getType, readLogFrom, isLive, buildCommand, wrapInDocker, configOf, screenOf, historyOf, sendKeys, sendMessage, activityOf, waitForRun, tmuxPath, recordSession, resumeSession, resumeAgentSession, enableRemoteControl } from "./runner";
import { transcriptMark, recordMessage, messageStatus, runMessages, waitForReply } from "./messages";
import { describeSession, sessionForPid, locateSession, transcriptMessages, codexThreadNear, type SessionInfo } from "./agents";
import { startScheduler, refreshNextRun, runWorkflow, computeNext } from "./scheduler";
import { validateCron } from "./cron";
import { renderDocs, apiIndex } from "./docs";
import { ttyFor, ttySocket, type TtyData } from "./tty";
import { chatFor, chatSocket, chatEarlier, chatBlob, chatSubagent, chatCwd, chatItems, type ChatData } from "./chat";
import { chatFile, chatPaths } from "./chat/files";
import { chatSend, chatInterrupt, chatScreen, chatCommands, chatUpload, deleteUploads, opensMenu } from "./chat/input";
import { permissionHook, answerRequest, requestsFor } from "./chat/approvals";
import { messageHook, statuslineHook, turnHook } from "./chat/live";
import { turnChanges, turnFileDiff, dropCheckpoints } from "./chat/checkpoints";
import { actor, identify, touch, online, passwordMatches, cleanName, makeSession, sessionCookie, cookieOf, loginBlocked, loginFailed, TOKEN_ACTOR, KEY_ACTOR_PREFIX, createApiKey } from "./auth";
import { googleLogin, googleStart, googleFinish, GoogleError, STATE_COOKIE } from "./google";
import { startJob, startQueue } from "./jobs";
import { capacity } from "./capacity";
import { systemUsage } from "./usage";
import { planLimits } from "./limits";
import { stats, sentMessages, noteSender } from "./stats";
import { startTokenIndex, tokensFresh } from "./tokens";
import { ccxStatus, ccxSearch, ccxSessions, ccxShow, ensureCcx } from "./ccx";
import { insidePath, listDir, writeFiles, decodeContent, extractInto, archiveOf, resultsOf, makeFolder } from "./files";
import { registerLw } from "./lw";
import { createWatch, listWatches, getWatchOut, cancelWatch, fireWatch, watchStats, watching, startWatches, type WatchInput } from "./watches";
import { setSetting, terminalMode, envTerminal, isTerminalMode, TERMINAL_MODES } from "./settings";
import { browsersOut, setupBrowsers, openBrowser, closeBrowser, viewUrl, cdpUrl, screenshot, act, logins, startLogin, forgetLogin, type Act } from "./browsers";
import { listSecrets, createSecret, updateSecret, deleteSecret, readValue, secretDetail, scanOut, importFound, suggestName, type Who } from "./secrets";

const PUBLIC_DIR = join(config.root, "public");
const startedAt = now();

// ---------------------------------------------------------------- helpers

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8" } });

async function body(req: Request): Promise<any> {
  const text = await req.text();
  if (!text.trim()) return {};
  try { return JSON.parse(text); } catch { throw new ApiError(400, "request body must be JSON"); }
}

function str(v: unknown, field: string, { required = false, def = "" } = {}): string {
  if (v === undefined || v === null) {
    if (required) throw new ApiError(400, `${field} is required`);
    return def;
  }
  if (typeof v !== "string") throw new ApiError(400, `${field} must be a string`);
  if (required && !v.trim()) throw new ApiError(400, `${field} is required`);
  return v;
}
function strArray(v: unknown, field: string): string[] {
  if (v === undefined || v === null) return [];
  if (typeof v === "string") return v.trim() ? splitArgs(v) : [];
  if (!Array.isArray(v) || !v.every((x) => typeof x === "string")) throw new ApiError(400, `${field} must be an array of strings`);
  return v;
}
function strMap(v: unknown, field: string): Record<string, string> {
  if (v === undefined || v === null) return {};
  if (typeof v !== "object" || Array.isArray(v)) throw new ApiError(400, `${field} must be an object of string values`);
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v as any)) out[k] = String(val);
  return out;
}
function int(v: unknown, field: string, def: number): number {
  if (v === undefined || v === null || v === "") return def;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw new ApiError(400, `${field} must be a non-negative integer`);
  return n;
}
function bool(v: unknown, def: boolean): boolean {
  if (v === undefined || v === null) return def;
  if (typeof v === "boolean") return v;
  if (v === 1 || v === "1" || v === "true") return true;
  if (v === 0 || v === "0" || v === "false") return false;
  throw new ApiError(400, "expected a boolean");
}
/** Split a shell-ish string into args, honoring single/double quotes. */
export function splitArgs(s: string): string[] {
  const out: string[] = [];
  const re = /"((?:\\.|[^"\\])*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) out.push(m[1] !== undefined ? m[1].replace(/\\(.)/g, "$1") : m[2] !== undefined ? m[2] : m[3]);
  return out;
}

function parseKind(v: unknown, def: string): string {
  if (v === undefined || v === null || v === "") return def;
  if (v !== "agent" && v !== "app") throw new ApiError(400, `kind must be "agent" or "app"`);
  return v;
}

/** An app's UI address: http(s), may contain {host}, which the console's page replaces with the host it was opened on. */
function parseUrl(v: unknown): string {
  const s = str(v, "url").trim();
  if (s && !/^https?:\/\/[^\s]+$/.test(s)) throw new ApiError(400, "url must start with http:// or https:// (use {host} for this machine, e.g. http://{host}:3000)");
  return s;
}

function typeWithAvailability(t: ProcessTypeRow) {
  const h = hydrate(t);
  const cmd = t.command.includes("{") ? t.command.split(/\s|\{/)[0] : t.command;
  return { ...h, available: Boolean(Bun.which(cmd, { PATH: process.env.PATH })), resolved: Bun.which(cmd, { PATH: process.env.PATH }) };
}

function workflowOut(w: WorkflowRow) {
  const last = db.query<{ id: number; status: string; started_at: number; ended_at: number | null }, [number]>(
    "SELECT id, status, started_at, ended_at FROM runs WHERE workflow_id = ? ORDER BY started_at DESC LIMIT 1").get(w.id);
  // config is a name: not parsed as JSON by hydrate (a config called "1" would become a number).
  return { ...hydrate(w), config: w.config, last_run: last ?? null };
}

function runOut(r: RunRow, { withOutput = true } = {}) {
  const h = hydrate(r);
  const meta: any = h.meta ?? {};
  // `type`: the same as type_name, under the name the process list uses.
  const out: any = {
    ...h, type: r.type_name, duration_ms: (r.ended_at ?? now()) - r.started_at, live: isLive(r.id),
    group: meta.group ?? null, parent_run: meta.parent_run ?? null, out_dir: (h.env as any)?.LOFIWAVE_OUT_DIR ?? null, ...activityOf(r),
  };
  // The session it is on now (the latest recorded), so a caller can go straight to …/sessions/:session_id/messages.
  out.session_id = db.query<{ session_id: string }, [number]>("SELECT session_id FROM sessions WHERE run_id = ? ORDER BY started_at DESC, id DESC LIMIT 1").get(r.id)?.session_id ?? null;
  if (!withOutput) delete out.output;
  else out.sessions = sessionsOf(r.id);
  return out;
}

function sessionsOf(runId: number): (SessionRow & Omit<SessionInfo, "agent" | "session_id">)[] {
  const run = db.query<RunRow, [number]>("SELECT * FROM runs WHERE id = ?").get(runId);
  return db.query<SessionRow, [number]>("SELECT * FROM sessions WHERE run_id = ? ORDER BY started_at").all(runId).map((s) => {
    const info = describeSession(s.agent, s.session_id, { cwd: s.cwd, transcript_path: s.transcript_path, model: s.model, pid: run?.status === "running" ? run.pid : null });
    return { ...s, ...info, agent: s.agent, session_id: s.session_id, cwd: s.cwd || info.cwd, model: s.model || info.model, transcript_path: s.transcript_path || info.transcript_path };
  });
}
/** Latest recorded session of a run (for the process list). */
function latestSessionOf(runId: number) { const all = sessionsOf(runId); return all.length ? all[all.length - 1] : null; }
function getSession(runId: number, sessionId: string): SessionRow {
  const s = db.query<SessionRow, [number, string]>("SELECT * FROM sessions WHERE run_id = ? AND session_id = ?").get(runId, sessionId);
  if (!s) throw new ApiError(404, `session ${sessionId} not found on run ${runId}`);
  return s;
}
/** A session id from a request: it ends up in a file path lookup and on a command line, so only id characters. */
function sessionIdOf(v: unknown): string {
  const id = str(v, "session_id", { required: true }).trim();
  if (!/^[A-Za-z0-9_.-]+$/.test(id) || id.includes("..")) throw new ApiError(400, "session_id has unexpected characters");
  return id;
}

function getWorkflow(id: number): WorkflowRow {
  const w = db.query<WorkflowRow, [number]>("SELECT * FROM workflows WHERE id = ?").get(id);
  if (!w) throw new ApiError(404, `workflow ${id} not found`);
  return w;
}

// ---------------------------------------------------------------- process listing

/** `drivable`: this process is an interactive run of ours, so the console already has a terminal on it. */
type ConsoleProcess = OsProcess & { type: string | null; run_id: number | null; managed: boolean; child: boolean; drivable: boolean; parent_cmd: string; workflow_name: string | null; session: SessionInfo | null };

/**
 * The folders agents were running in at the last process scan. The path picker uses these rather than scanning itself:
 * a scan (ps, then lsof for each agent on a Mac) takes about half a second, and the console's poll does one anyway.
 */
let procCwds: { at: number; cwds: string[] } = { at: 0, cwds: [] };
let procScan: Promise<unknown> | null = null;
function recentProcessCwds(): string[] {
  if (Date.now() - procCwds.at > 30_000 && !procScan) procScan = listConsoleProcesses().catch(() => {}).finally(() => { procScan = null; });
  return procCwds.cwds;
}

async function listConsoleProcesses(filterType?: string, filterKind?: string): Promise<ConsoleProcess[]> {
  const allTypes = db.query<ProcessTypeRow, []>("SELECT * FROM process_types").all();
  const kindOf = new Map(allTypes.map((t) => [t.name, t.kind]));
  const types = allTypes.filter((t) => t.detect);
  const detectors = types.map((t) => {
    try { return { name: t.name, re: new RegExp(t.detect) }; } catch { return null; }
  }).filter(Boolean) as { name: string; re: RegExp }[];
  const runningRuns = db.query<RunRow, []>("SELECT * FROM runs WHERE status = 'running' AND pid IS NOT NULL").all();
  const byPid = new Map(runningRuns.map((r) => [r.pid as number, r]));
  const self = process.pid;
  const os = (await listOsProcesses()).filter((p) => !/^tmux(\s|$)/.test(p.cmd));
  const parentOf = new Map(os.map((p) => [p.pid, p.ppid]));
  const cmdOf = new Map(os.map((p) => [p.pid, p.cmd]));
  /** Walk up the tree: is this pid a descendant of a managed run? */
  const owningRun = (pid: number): RunRow | null => {
    let cur = pid;
    for (let i = 0; i < 64 && cur > 1; i++) {
      const r = byPid.get(cur);
      if (r) return r;
      const pp = parentOf.get(cur);
      if (pp === undefined || pp === cur) break;
      cur = pp;
    }
    return null;
  };
  const out: ConsoleProcess[] = [];
  for (const p of os) {
    if (p.pid === self) continue;
    const run = owningRun(p.pid);
    let type = run?.type_name ?? null;
    if (!type) {
      // Skip the `ps`/powershell we spawned and anything mentioning this server.
      if (/^ps -eo |powershell.*Win32_Process|(?:agent-console|lofiwave)\/src\/server\.ts/.test(p.cmd)) continue;
      type = detectors.find((d) => d.re.test(p.cmd))?.name ?? null;
    }
    if (!type) continue;
    if (filterType && type !== filterType) continue;
    if (filterKind && kindOf.get(type) !== filterKind) continue;
    const child = Boolean(run && run.pid !== p.pid);
    // What the agent calls this session: Claude's own registry knows every running claude (managed or not); codex only via our run record.
    const session = sessionForPid(p.pid) ?? (run && !child ? latestSessionOf(run.id) : null);
    out.push({ ...p, type, run_id: run?.id ?? null, managed: Boolean(run), child, drivable: Boolean(run && !child && JSON.parse(run.meta || "{}").interactive), parent_cmd: cmdOf.get(p.ppid) ?? "", workflow_name: run?.workflow_name ?? null, session });
  }
  const cwds = await cwdsOf(out.filter((p) => !byPid.get(p.pid)?.cwd));
  for (const p of out) {
    p.cwd = byPid.get(p.pid)?.cwd ?? cwds.get(p.pid) ?? null;
    // A codex we didn't start: its threads live in Codex's app-server daemon, so go by folder and start time instead.
    if (p.type === "codex" && !p.session && !p.managed && p.cwd && p.elapsedSec !== null) {
      const t = codexThreadNear(p.cwd, Date.now() - p.elapsedSec * 1000, /\sexec(\s|$)/.test(p.cmd) ? "exec" : "tui");
      if (t) p.session = describeSession("codex", t.id, { cwd: t.cwd, transcript_path: t.rollout_path });
    }
  }
  if (!filterType) procCwds = { at: Date.now(), cwds: out.map((p) => p.cwd).filter(Boolean) as string[] };
  out.sort((a, b) => (b.elapsedSec ?? 0) - (a.elapsedSec ?? 0));
  return out;
}

// ---------------------------------------------------------------- routes

type Handler = (req: Request, params: Record<string, string>, url: URL) => Promise<Response> | Response;
const routes: { method: string; pattern: RegExp; keys: string[]; handler: Handler }[] = [];
function route(method: string, path: string, handler: Handler) {
  const keys: string[] = [];
  const pattern = new RegExp("^" + path.replace(/:(\w+)/g, (_, k) => { keys.push(k); return "([^/]+)"; }) + "/?$");
  routes.push({ method, pattern, keys, handler });
}

route("GET", "/api", (req) => json(apiIndex(baseUrl(req))));
route("GET", "/api/docs", (req) =>
  new Response(renderDocs(baseUrl(req), true), { headers: { "content-type": "text/markdown; charset=utf-8", "access-control-allow-origin": "*" } }));

route("GET", "/api/health", () => json({ ok: true, uptime_ms: now() - startedAt }));

route("GET", "/api/system", async () => {
  const addresses: Record<string, string[]> = {};
  const nets = (await import("node:os")).networkInterfaces();
  for (const [name, list] of Object.entries(nets)) {
    for (const a of list ?? []) if (a.family === "IPv4" && !a.internal) (addresses[name] ??= []).push(a.address);
  }
  let tailscale: any = null;
  if (Bun.which("tailscale")) {
    try {
      const p = Bun.spawn(["tailscale", "status", "--json"], { stdout: "pipe", stderr: "ignore" });
      const txt = await new Response(p.stdout).text();
      await p.exited;
      const s = JSON.parse(txt);
      tailscale = { state: s.BackendState, ips: s.TailscaleIPs ?? [], dns_name: s.Self?.DNSName?.replace(/\.$/, "") ?? null };
    } catch { tailscale = { state: "unknown" }; }
  }
  return json({
    hostname: hostname(), platform: process.platform, pid: process.pid, bun: Bun.version,
    tmux: tmuxPath(), host: config.host, port: config.port, data_dir: config.dataDir, auth_required: true,
    uptime_ms: now() - startedAt, addresses, tailscale, server_time: now(), capacity: capacity(),
  });
});

/** Memory, CPU and disk, what lofiwave and each live run use (whole process trees), outside agents, and how many more fit. */
route("GET", "/api/system/usage", async () => json(await systemUsage()));

/** Claude and Codex plan limits: used %, resets and pace per window, as of each agent's last request here. */
route("GET", "/api/system/limits", () => json(planLimits()));

/** Advanced → Stats: messages and tokens per person (by who sent each prompt), per session and per folder. */
route("GET", "/api/stats", async (_req, _p, url) => { await tokensFresh(); return json(stats(Number(url.searchParams.get("days") ?? 7))); });
/** What one person sent (?person=, '' = no known sender), newest first, with each prompt's tokens. */
route("GET", "/api/stats/messages", (_req, _p, url) =>
  json(sentMessages(url.searchParams.get("person") ?? "", Number(url.searchParams.get("days") ?? 7), now(), Number(url.searchParams.get("limit") ?? 100) || 100)));

// ---- people (with PASSWORD set: name + shared password login; with GOOGLE_*: Google sign-in; and who's online)
route("GET", "/api/auth", () => json({ password_login: Boolean(config.password), google_login: googleLogin() }));

/** Sign in with Google: off to Google's account picker, and back (directly or through the relay) to the callback. */
route("GET", "/api/auth/google/start", (req) => {
  if (!googleLogin()) throw new ApiError(404, "Google sign-in is off (set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET and GOOGLE_ALLOWED)");
  const { location, nonce } = googleStart(baseUrl(req));
  const secure = new URL(baseUrl(req)).protocol === "https:";
  return new Response(null, { status: 302, headers: { location, "set-cookie": `${STATE_COOKIE}=${nonce}; Path=/api/auth/google; Max-Age=600; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}` } });
});
route("GET", "/api/auth/google/callback", async (req, _p, url) => {
  const clear = `${STATE_COOKIE}=; Path=/api/auth/google; Max-Age=0; HttpOnly; SameSite=Lax`;
  try {
    if (!googleLogin()) throw new GoogleError("Google sign-in is off here.");
    let { name } = await googleFinish(url, cookieOf(req, STATE_COOKIE));
    if (name === TOKEN_ACTOR || name.startsWith(KEY_ACTOR_PREFIX)) name = `${name} (google)`;
    const { value, maxAge } = makeSession(name);
    touch(name);
    const headers = new Headers({ location: "/" });
    headers.append("set-cookie", sessionCookie(req, value, maxAge));
    headers.append("set-cookie", clear);
    return new Response(null, { status: 302, headers });
  } catch (e) {
    if (!(e instanceof GoogleError)) throw e;
    const page = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Sign-in failed</title>` +
      `<body style="font:16px system-ui;max-width:32rem;margin:15vh auto;padding:0 16px"><h1 style="font-size:1.3rem">Couldn't sign you in</h1>` +
      `<p>${Bun.escapeHTML(e.message)}</p><p><a href="/">Back to the console</a></p>`;
    return new Response(page, { status: 403, headers: { "content-type": "text/html; charset=utf-8", "set-cookie": clear } });
  }
});

route("POST", "/api/login", async (req) => {
  const ip = clientIp(req);
  if (!config.password) throw new ApiError(400, "password login is off (set PASSWORD); use the API token");
  if (loginBlocked(ip)) throw new ApiError(429, "too many failed attempts; try again in a few minutes");
  const b = await body(req);
  const name = cleanName(b.name);
  if (!name) throw new ApiError(400, "name is required");
  if (name === TOKEN_ACTOR || name.startsWith(KEY_ACTOR_PREFIX)) throw new ApiError(400, `"${name}" is reserved; pick another name`);
  if (!passwordMatches(b.password)) { loginFailed(ip); throw new ApiError(401, "wrong password"); }
  const { value, maxAge } = makeSession(name);
  touch(name);
  const res = json({ ok: true, name });
  res.headers.set("set-cookie", sessionCookie(req, value, maxAge));
  return res;
});

route("POST", "/api/logout", (req) => {
  const res = json({ ok: true });
  res.headers.set("set-cookie", sessionCookie(req, "", 0));
  return res;
});

route("GET", "/api/me", () => json({ name: actor.getStore() ?? null, password_login: Boolean(config.password), google_login: googleLogin(), online: online() }));

// ---- API keys (for agents and scripts). An API key can use the API but not make or revoke keys.
const keyOut = ({ hash: _h, ...k }: ApiKeyRow) => k;
function keyAdmin() {
  if ((actor.getStore() ?? "").startsWith(KEY_ACTOR_PREFIX)) throw new ApiError(403, "API keys can't manage API keys; sign in to the UI or use the console token");
}
route("GET", "/api/keys", () => { keyAdmin(); return json(db.query<ApiKeyRow, []>("SELECT * FROM api_keys ORDER BY created_at DESC").all().map(keyOut)); });
route("POST", "/api/keys", async (req) => {
  keyAdmin();
  const name = str((await body(req)).name, "name", { required: true }).trim().slice(0, 60);
  if (!name) throw new ApiError(400, "name is required");
  const { key, row } = createApiKey(name, actor.getStore() ?? "");
  return json({ ...keyOut(row), key }, 201);
});
route("DELETE", "/api/keys/:id", (_r, p) => {
  keyAdmin();
  if (!db.prepare("DELETE FROM api_keys WHERE id = ?").run(Number(p.id)).changes) throw new ApiError(404, `API key ${p.id} not found`);
  return json({ ok: true });
});

// ---- keys: API keys and secrets for this machine's agents, encrypted at rest (src/secrets.ts; `lw keys` in a run).
// Not /api/keys, which is the console's own API keys above.
const keyUser = (req: Request): Who => {
  const run = Number(req.headers.get("x-lofiwave-run") ?? "");
  return { actor: actor.getStore() ?? "", run: Number.isInteger(run) && run > 0 ? run : null };
};
const tagList = (v: unknown) => (v === undefined ? undefined : strArray(v, "tags"));
route("GET", "/api/secrets", (_r, _p, url) => json(listSecrets(url.searchParams.get("q") ?? "")));
route("POST", "/api/secrets", async (req) => {
  const b = await body(req);
  return json(createSecret({
    name: str(b.name, "name", { required: true }), value: str(b.value, "value", { required: true }), env: str(b.env, "env"), service: str(b.service, "service"),
    note: str(b.note, "note"), fields: strMap(b.fields, "fields"), tags: tagList(b.tags),
  }, keyUser(req)), 201);
});
route("GET", "/api/secrets/scan", async (_r, _p, url) => json(await scanOut(url.searchParams.get("refresh") === "1")));
route("POST", "/api/secrets/import", async (req) => {
  const b = await body(req);
  const file = str(b.file, "file", { required: true }), v = str(b.var, "var", { required: true });
  return json(await importFound({ file, var: v, name: str(b.name, "name") || undefined, env: str(b.env, "env") || undefined, service: str(b.service, "service"), note: str(b.note, "note"), fields: strMap(b.fields, "fields"), tags: tagList(b.tags) }, keyUser(req)), 201);
});
route("GET", "/api/secrets/suggest-name", (_r, _p, url) => json({ name: suggestName(url.searchParams.get("env") ?? "key", url.searchParams.get("file") ?? "") }));
route("GET", "/api/secrets/:name", (_r, p) => json(secretDetail(p.name)));
route("PUT", "/api/secrets/:name", async (req, p) => {
  const b = await body(req);
  return json(updateSecret(p.name, {
    rename: b.name === undefined ? undefined : str(b.name, "name"), value: b.value === undefined ? undefined : str(b.value, "value"),
    env: b.env === undefined ? undefined : str(b.env, "env"), service: b.service === undefined ? undefined : str(b.service, "service"),
    note: b.note === undefined ? undefined : str(b.note, "note"), fields: b.fields === undefined ? undefined : (b.fields as Record<string, string>),
    tags: tagList(b.tags), replace_fields: b.replace_fields === true,
  }, keyUser(req)));
});
route("DELETE", "/api/secrets/:name", (_r, p) => { deleteSecret(p.name); return json({ ok: true }); });
// The value itself: POST, so it is never cached or prefetched, and logged with what it is for.
route("POST", "/api/secrets/:name/value", async (req, p) => {
  const b = await body(req).catch(() => ({}));
  return json(readValue(p.name, typeof b.use === "string" ? b.use : "reveal", keyUser(req), typeof b.detail === "string" ? b.detail : ""));
});

// ---- cloud browsers (optional, src/browsers.ts; `lw browser` in a run). Off until a Kernel key is picked.
route("GET", "/api/browsers", async (req) => json(await browsersOut(keyUser(req))));
/** {key: "name in Keys"}, or {value: "sk_…"} to save a new key as `kernel` first; {key: null} turns it off. */
route("PUT", "/api/browsers/setup", async (req) => {
  const b = await body(req), who = keyUser(req);
  if (b.key === null) await setupBrowsers(null, who);
  else if (b.value !== undefined) {
    const name = suggestName("kernel");
    createSecret({ name, value: str(b.value, "value", { required: true }).trim(), env: "KERNEL_API_KEY", service: "kernel.sh", note: "Cloud browsers (lw browser)" }, who);
    try { await setupBrowsers(name, who); } catch (e) { deleteSecret(name); throw e; }
  } else await setupBrowsers(str(b.key, "key", { required: true }), who);
  return json(await browsersOut(who));
});
route("POST", "/api/browsers", async (req) => {
  const b = await body(req);
  return json(await openBrowser({ url: str(b.url, "url", { required: true }), profile: str(b.profile, "profile") || undefined, no_submit: b.no_submit === true, idle_sec: b.idle_sec === undefined ? undefined : int(String(b.idle_sec), "idle_sec", 600) }, keyUser(req)), 201);
});
route("GET", "/api/browsers/logins", async (req) => json(await logins(keyUser(req))));
route("POST", "/api/browsers/logins", async (req) => {
  const b = await body(req);
  return json(await startLogin({ url: str(b.url, "url", { required: true }), profile: str(b.profile, "profile") || undefined }, keyUser(req)));
});
route("DELETE", "/api/browsers/logins/:profile", async (req, p) => { await forgetLogin(p.profile, keyUser(req)); return json({ ok: true }); });
route("DELETE", "/api/browsers/:id", async (req, p) => { await closeBrowser(p.id, keyUser(req)); return json({ ok: true }); });
route("POST", "/api/browsers/:id/view", async (req, p) => {
  const b = await body(req);
  return json(await viewUrl(p.id, b.control === true, Math.min(Math.max(int(String(b.ttl_sec ?? 3600), "ttl_sec", 3600), 60), 259_200), keyUser(req)));
});
route("POST", "/api/browsers/:id/cdp", async (req, p) => json(await cdpUrl(p.id, keyUser(req))));
route("POST", "/api/browsers/:id/screenshot", async (req, p) => new Response(await screenshot(p.id, keyUser(req)), { headers: { "content-type": "image/png", "cache-control": "no-store" } }));
/** One step on the page: {do: goto|read|back|click|fill|select|press|upload|js, …}. Answers with the page after it. */
route("POST", "/api/browsers/:id/act", async (req, p) => {
  const b = await body(req), need = (k: string) => str(b[k], k, { required: true });
  const steps: Record<string, () => Act> = {
    goto: () => ({ do: "goto", url: need("url") }), read: () => ({ do: "read" }), back: () => ({ do: "back" }), click: () => ({ do: "click", ref: need("ref") }),
    fill: () => ({ do: "fill", ref: need("ref"), text: str(b.text, "text") }), select: () => ({ do: "select", ref: need("ref"), text: need("text") }),
    press: () => ({ do: "press", key: need("key") }), js: () => ({ do: "js", code: need("code") }),
    upload: () => ({ do: "upload", ref: need("ref"), name: need("name"), data: new Uint8Array(Buffer.from(need("data"), "base64")) }),
  };
  if (!Object.hasOwn(steps, b.do)) throw new ApiError(400, `do must be one of ${Object.keys(steps).join(", ")}`);
  return json(await act(p.id, steps[b.do](), keyUser(req)));
});

// ---- paths (recent working directories + filesystem completion, for the UI's path picker)
route("GET", "/api/paths", async (_r, _p, url) => {
  const q = (url.searchParams.get("q") ?? "").trim();
  // dirs=1: only the folders in q (the folder browser), not the recent ones that match it.
  const dirsOnly = url.searchParams.get("dirs") === "1";
  const limit = Math.min(int(url.searchParams.get("limit"), "limit", 20), dirsOnly ? 1000 : 100);
  const home = homedir();
  const expand = (p: string) => (p === "~" ? home : p.startsWith("~/") ? home + p.slice(1) : p); // keeps a trailing / (join drops it)
  const seen = new Map<string, { path: string; source: string; last_used: number }>();
  const add = (path: string | null, source: string, last_used: number) => {
    if (!path) return;
    const cur = seen.get(path);
    if (!cur || cur.last_used < last_used || (cur.source === "process" && source !== "process")) seen.set(path, { path, source, last_used });
  };
  if (!dirsOnly) {
    for (const r of db.query<{ cwd: string; t: number }, []>("SELECT cwd, MAX(started_at) t FROM runs GROUP BY cwd ORDER BY t DESC LIMIT 200").all()) add(r.cwd, "run", r.t);
    for (const w of db.query<{ cwd: string; t: number }, []>("SELECT cwd, COALESCE(last_run_at, updated_at) t FROM workflows").all()) add(w.cwd, "workflow", w.t);
    for (const cwd of recentProcessCwds()) add(cwd, "process", 0);
  }
  const needle = expand(q).toLowerCase();
  let known = [...seen.values()].filter((e) => !needle || e.path.toLowerCase().includes(needle) || fuzzy(needle, e.path.toLowerCase()));
  known.sort((a, b) => b.last_used - a.last_used);
  known = known.slice(0, limit);

  // Filesystem completion: when the query looks like a path, list matching directories.
  const fs: { path: string; source: string; last_used: number }[] = [];
  if (q.startsWith("/") || q.startsWith("~") || q.startsWith(".")) {
    const full = expand(q);
    const endsWithSep = full.endsWith("/");
    const dir = endsWithSep ? full : dirname(full);
    const prefix = endsWithSep ? "" : basename(full).toLowerCase();
    try {
      const entries = readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && (prefix ? e.name.toLowerCase().startsWith(prefix) : !e.name.startsWith(".")))
        .map((e) => join(dir, e.name)).sort();
      for (const p of entries.slice(0, limit)) if (!seen.has(p) || !known.some((k) => k.path === p)) fs.push({ path: p, source: "fs", last_used: 0 });
    } catch { /* not a directory or unreadable */ }
  }
  return json({ paths: [...known, ...fs].slice(0, Math.max(limit, known.length + Math.min(fs.length, limit))), home });
});

/** Subsequence match ("robi2" matches "/home/x/robot/i2rt"). */
function fuzzy(needle: string, hay: string): boolean {
  let i = 0;
  for (const ch of hay) if (ch === needle[i]) i++;
  return i === needle.length;
}

// ---- process types
route("GET", "/api/process-types", () =>
  json(db.query<ProcessTypeRow, []>("SELECT * FROM process_types ORDER BY builtin DESC, name").all().map(typeWithAvailability)));

route("GET", "/api/process-types/:name", (_r, p) => json(typeWithAvailability(getType(p.name))));

route("POST", "/api/process-types", async (req) => {
  const b = await body(req);
  const name = str(b.name, "name", { required: true }).trim();
  if (!/^[a-zA-Z0-9_.-]+$/.test(name)) throw new ApiError(400, "name may only contain letters, digits, _ . -");
  const command = str(b.command, "command", { required: true });
  const args = strArray(b.args, "args");
  const env = strMap(b.env, "env");
  const detect = str(b.detect, "detect");
  if (detect) { try { new RegExp(detect); } catch (e: any) { throw new ApiError(400, `detect is not a valid regex: ${e.message}`); } }
  const kind = parseKind(b.kind, "app");
  const default_cwd = str(b.default_cwd, "default_cwd").trim();
  const interactive_args = strArray(b.interactive_args, "interactive_args");
  const resume_args = strArray(b.resume_args, "resume_args");
  const url = parseUrl(b.url);
  const t = now();
  try {
    db.prepare(`INSERT INTO process_types (name, description, command, args, interactive_args, resume_args, env, detect, builtin, kind, default_cwd, url, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,0,?,?,?,?,?)`)
      .run(name, str(b.description, "description"), command, JSON.stringify(args), JSON.stringify(interactive_args), JSON.stringify(resume_args), JSON.stringify(env), detect, kind, default_cwd, url, t, t);
  } catch (e: any) {
    if (String(e.message).includes("UNIQUE")) throw new ApiError(409, `process type "${name}" already exists`);
    throw e;
  }
  return json(typeWithAvailability(getType(name)), 201);
});

route("PUT", "/api/process-types/:name", async (req, p) => {
  const cur = getType(p.name);
  const b = await body(req);
  const command = b.command === undefined ? cur.command : str(b.command, "command", { required: true });
  const args = b.args === undefined ? JSON.parse(cur.args) : strArray(b.args, "args");
  const env = b.env === undefined ? JSON.parse(cur.env) : strMap(b.env, "env");
  const detect = b.detect === undefined ? cur.detect : str(b.detect, "detect");
  if (detect) { try { new RegExp(detect); } catch (e: any) { throw new ApiError(400, `detect is not a valid regex: ${e.message}`); } }
  const description = b.description === undefined ? cur.description : str(b.description, "description");
  const kind = b.kind === undefined ? cur.kind : parseKind(b.kind, cur.kind);
  const default_cwd = b.default_cwd === undefined ? cur.default_cwd : str(b.default_cwd, "default_cwd").trim();
  const interactive_args = b.interactive_args === undefined ? JSON.parse(cur.interactive_args || "[]") : strArray(b.interactive_args, "interactive_args");
  const resume_args = b.resume_args === undefined ? JSON.parse(cur.resume_args || "[]") : strArray(b.resume_args, "resume_args");
  const url = b.url === undefined ? cur.url : parseUrl(b.url);
  db.prepare("UPDATE process_types SET description=?, command=?, args=?, interactive_args=?, resume_args=?, env=?, detect=?, kind=?, default_cwd=?, url=?, updated_at=? WHERE id=?")
    .run(description, command, JSON.stringify(args), JSON.stringify(interactive_args), JSON.stringify(resume_args), JSON.stringify(env), detect, kind, default_cwd, url, now(), cur.id);
  return json(typeWithAvailability(getType(p.name)));
});

route("DELETE", "/api/process-types/:name", (_r, p) => {
  const cur = getType(p.name);
  if (cur.builtin) throw new ApiError(400, "built-in process types cannot be deleted (you can edit them)");
  const used = db.query<{ n: number }, [string]>("SELECT COUNT(*) n FROM workflows WHERE type_name = ?").get(p.name)!.n;
  if (used) throw new ApiError(409, `process type is used by ${used} workflow(s)`);
  db.prepare("DELETE FROM process_types WHERE id = ?").run(cur.id);
  return json({ ok: true });
});

// ---- processes (live view)
route("GET", "/api/processes", async (_r, _p, url) =>
  json(await listConsoleProcesses(url.searchParams.get("type") ?? undefined, url.searchParams.get("kind") ?? undefined)));

/** A swarm's name: shared by the runs started for one job. */
function groupName(v: unknown): string | null {
  const g = str(v, "group").trim();
  if (!g) return null;
  if (!/^[A-Za-z0-9_.:@-]{1,100}$/.test(g)) throw new ApiError(400, "group may only contain letters, digits and _ . : @ - (up to 100)");
  return g;
}

route("POST", "/api/processes", async (req) => {
  const b = await body(req);
  const typeName = str(b.type, "type", { required: true });
  const cwd = str(b.cwd, "cwd") || getType(typeName).default_cwd;
  // The controller run that started this one: the body's parent_run, or the X-Lofiwave-Run header (its AGENT_CONSOLE_RUN_ID).
  const parentRaw = b.parent_run ?? req.headers.get("x-lofiwave-run") ?? null;
  const parent = parentRaw === null || parentRaw === "" ? null : getRunOr400(int(parentRaw, "parent_run", 0));
  // A worker joins its controller's group unless it names its own.
  const group = groupName(b.group) ?? (parent ? JSON.parse(parent.meta || "{}").group ?? null : null);
  if (b.files !== undefined && (typeof b.files !== "object" || b.files === null || Array.isArray(b.files))) throw new ApiError(400, "files must be an object of {path: content}");
  const files = Object.entries(b.files ?? {}).map(([path, v]) => ({ path, data: decodeContent(v, `files["${path}"]`) }));
  const mkdirCwd = bool(b.mkdir_cwd, false);
  const meta: Record<string, any> = {};
  if (group) meta.group = group;
  if (parent) meta.parent_run = parent.id;
  // Presets: the ones asked for ([] = none), else the machine's defaults for a new agent session. A swarm's worker
  // (it has a controller) gets none unless it asks: its brief says how to work.
  const asked = asApiCfg(() => presetNames(b.presets));
  const presets = asked ?? (getType(typeName).kind === "agent" && !parent ? defaultPresets().names : []);
  const run = await startJob({
    typeName,
    cwd,
    meta,
    prompt: str(b.prompt, "prompt"),
    extraArgs: strArray(b.extra_args, "extra_args"),
    env: strMap(b.env, "env"),
    timeoutSec: int(b.timeout_sec, "timeout_sec", 0),
    // Agents start interactive unless the caller asks for headless; apps stay headless unless asked.
    // On an e2b target an agent gets a live terminal in its sandbox, so it starts interactive there too.
    interactive: bool(b.interactive, getType(typeName).kind === "agent" && (b.target ? Boolean(targetOf(str(b.target, "target").trim())) : Boolean(tmuxPath()))),
    // Unset: the default for interactive claude runs (AGENT_IDLE_STOP_SEC); false: never; true: as soon as a workflow run would.
    stopWhenIdle: b.stop_when_idle === undefined || b.stop_when_idle === null ? undefined : bool(b.stop_when_idle, false),
    idleStopSec: b.idle_stop_sec === undefined || b.idle_stop_sec === null ? undefined : int(b.idle_stop_sec, "idle_stop_sec", 0),
    trust: bool(b.trust, true),
    terminal: str(b.terminal, "terminal"),
    trigger: "manual",
    target: str(b.target, "target").trim() || undefined,
    inputDir: str(b.input_dir, "input_dir").trim() || undefined,
    config: configName(b.config),
    presets,
  }, {
    queue: bool(b.queue, false),
    // Once it is going to start (or wait in the queue): make its folder and put its files in.
    prepare: () => {
      if (mkdirCwd && cwd && !existsSync(cwd)) makeFolder(cwd, config.cwdRoots);
      if (files.length) {
        if (!cwd || !existsSync(cwd)) throw new ApiError(400, `cwd does not exist: ${cwd} (pass "mkdir_cwd": true to create it)`);
        writeFiles(cwd, files);
      }
    },
  });
  return json(runOut(run), run.status === "queued" ? 202 : 201);
});

function getRunOr400(id: number): RunRow {
  const r = db.query<RunRow, [number]>("SELECT * FROM runs WHERE id = ?").get(id);
  if (!r) throw new ApiError(400, `parent_run ${id} not found`);
  return r;
}

// ---- console (the session-first working view): everything live, in one call
route("GET", "/api/console", async () => {
  const running = db.query<RunRow, []>("SELECT * FROM runs WHERE status = 'running' ORDER BY started_at DESC").all();
  const withSessions = (r: RunRow) => ({ ...runOut(r, { withOutput: false }), sessions: sessionsOf(r.id) });
  // live: interactive runs — the ones with a tmux pane you can actually type into.
  const live = running.filter((r) => JSON.parse(r.meta || "{}").interactive).map(withSessions);
  // headless: running but not drivable (a scheduled workflow, `claude -p`); shown so the view accounts for all activity.
  const headless = running.filter((r) => !JSON.parse(r.meta || "{}").interactive).map(withSessions);
  const liveRunIds = new Set(live.map((r) => r.id));
  // adoptable: agent processes on this machine the console cannot drive (started in a terminal, or a headless run).
  // live_run: the conversation is already open in one of ours, so this process is a second copy, not one to take over.
  const liveBySession = new Map(live.flatMap((r) => r.sessions.map((s) => [s.session_id, r.id] as const)));
  const adoptable = (await listConsoleProcesses(undefined, "agent")).filter((p) => !p.child && !(p.run_id && liveRunIds.has(p.run_id)))
    .map((p) => ({ ...p, live_run: (p.session?.session_id && liveBySession.get(p.session.session_id)) || null }));
  // asleep: idle sessions whose process was ended to free memory; a message wakes them (unless they are open again already).
  const liveSids = new Set(live.flatMap((r) => r.sessions.map((s: { session_id: string }) => s.session_id)));
  const asleep = db.query<RunRow, []>("SELECT * FROM runs WHERE status != 'running' AND json_extract(meta, '$.asleep') IS NOT NULL ORDER BY ended_at DESC LIMIT 100").all()
    .map(withSessions).filter((r) => !r.sessions.some((s: { session_id: string }) => liveSids.has(s.session_id)));
  const asleepIds = new Set(asleep.map((r) => r.id));
  // ended: recent interactive runs that have stopped, newest first, one per conversation, leaving out any that is live again.
  const seen = new Set([...live, ...asleep].flatMap((r) => r.sessions.map((s: { session_id: string }) => s.session_id)));
  const ended = db.query<RunRow, []>("SELECT * FROM runs WHERE status != 'running' AND json_extract(meta, '$.interactive') = 1 ORDER BY pinned_at IS NULL, started_at DESC LIMIT 100").all()
    .filter((r) => !asleepIds.has(r.id)).map(withSessions)
    .filter((r) => {
      const sid = r.sessions.at(-1)?.session_id;
      if (!sid) return true;
      if (seen.has(sid)) return false;
      seen.add(sid);
      return true;
    })
    .slice(0, 30);
  return json({ live, asleep, headless, adoptable, ended });
});

route("POST", "/api/processes/preview", async (req) => {
  const b = await body(req);
  const type = getType(str(b.type, "type", { required: true }));
  const interactive = bool(b.interactive, type.kind === "agent" && Boolean(tmuxPath()));
  const name = configName(b.config);
  const picked = type.kind === "agent" ? asApiCfg(() => presetNames(b.presets)) ?? defaultPresets().names : [];
  const presetText = presetInstructions(picked);
  const named = name ? configOf(name) : null;
  const runConfig = presetText ? { name: named?.name ?? "", description: "", env: {}, docker: null, ...(named ?? {}), instructions: [presetText, named?.instructions ?? ""].filter((x) => x.trim()).join("\n\n") } : named;
  const cwd = str(b.cwd, "cwd") || type.default_cwd || ".";
  let built = buildCommand(type, { cwd, prompt: str(b.prompt, "prompt"), extraArgs: strArray(b.extra_args, "extra_args"), interactive, runConfig });
  // The container's name and env keys are picked at start; these stand in for them.
  if (runConfig?.docker) built = wrapInDocker(runConfig.docker, built, { name: "lofiwave-…", cwd, interactive, envKeys: Object.keys({ LOFIWAVE_OUT_DIR: "", ...JSON.parse(type.env || "{}"), LOFIWAVE_CONFIG: "", ...runConfig.env, ...strMap(b.env, "env"), AGENT_CONSOLE_RUN_ID: "" }) });
  return json({ command: built.command, args: built.args, interactive, tmux: interactive ? tmuxPath() : undefined, config: named?.name, presets: picked, docker: Boolean(runConfig?.docker) });
});

route("DELETE", "/api/processes/:pid", async (_r, p, url) => {
  const pid = Number(p.pid);
  if (!Number.isInteger(pid) || pid <= 1) throw new ApiError(400, "invalid pid");
  if (pid === process.pid) throw new ApiError(400, "refusing to kill the console itself");
  const force = bool(url.searchParams.get("force"), false);
  const run = db.query<RunRow, [number]>("SELECT * FROM runs WHERE pid = ? AND status = 'running'").get(pid);
  if (run) return json({ ok: true, run: runOut(await killRun(run.id, force)) });
  try { await killTree(pid, force); } catch (e: any) {
    if (e?.code === "ESRCH") throw new ApiError(404, `no process with pid ${pid}`);
    if (e?.code === "EPERM") throw new ApiError(403, `not permitted to signal pid ${pid}`);
    throw e;
  }
  return json({ ok: true, pid, signal: force ? "SIGKILL" : "SIGTERM" });
});

// Turn on Remote Control in a running claude session: typed into its tmux pane, or (replace: true) by reopening it here.
route("POST", "/api/processes/:pid/remote-control", async (req, p) => {
  const pid = Number(p.pid);
  if (!Number.isInteger(pid) || pid <= 1) throw new ApiError(400, "invalid pid");
  const b = await body(req);
  const r = await enableRemoteControl(pid, { replace: bool(b.replace, false), terminal: str(b.terminal, "terminal") });
  return json({ ...r, run: r.run ? runOut(r.run) : undefined }, r.run ? 201 : 200);
});

// ---- workflows
function parseWorkflowBody(b: any, cur?: WorkflowRow) {
  const pick = <T,>(key: string, parse: (v: unknown) => T, def: T): T => (b[key] === undefined ? def : parse(b[key]));
  const name = pick("name", (v) => str(v, "name", { required: true }).trim(), cur?.name ?? "");
  if (!name) throw new ApiError(400, "name is required");
  const type_name = pick("type", (v) => str(v, "type", { required: true }), cur?.type_name ?? "");
  getType(type_name);
  const target = pick("target", (v) => str(v, "target").trim(), cur?.target ?? "");
  if (target) targetOf(target);
  const cfg = pick("config", (v) => configName(v) ?? "", cur?.config ?? "");
  if (cfg && target && configOf(cfg).docker) throw new ApiError(400, `config "${cfg}" runs in Docker; it can't be used on target "${target}"`);
  // On a target the process runs in the target's folder; cwd is only kept for running it here.
  const cwd = pick("cwd", (v) => str(v, "cwd"), cur?.cwd ?? "") || getType(type_name).default_cwd;
  if (!cwd && !target) throw new ApiError(400, "cwd is required (the process type has no default_cwd)");
  const schedule = pick("schedule", (v) => str(v, "schedule").trim(), cur?.schedule ?? "");
  if (schedule) { const err = validateCron(schedule); if (err) throw new ApiError(400, `invalid schedule: ${err}`); }
  return {
    name, type_name, cwd, schedule, target, config: cfg,
    prompt: pick("prompt", (v) => str(v, "prompt"), cur?.prompt ?? ""),
    extra_args: pick("extra_args", (v) => strArray(v, "extra_args"), cur ? JSON.parse(cur.extra_args) : []),
    env: pick("env", (v) => strMap(v, "env"), cur ? JSON.parse(cur.env) : {}),
    enabled: pick("enabled", (v) => bool(v, true), cur ? cur.enabled === 1 : true),
    timeout_sec: pick("timeout_sec", (v) => int(v, "timeout_sec", 0), cur?.timeout_sec ?? 0),
    allow_overlap: pick("allow_overlap", (v) => bool(v, false), cur ? cur.allow_overlap === 1 : false),
  };
}

route("GET", "/api/workflows", () => json(db.query<WorkflowRow, []>("SELECT * FROM workflows ORDER BY name").all().map(workflowOut)));
route("GET", "/api/workflows/:id", (_r, p) => json(workflowOut(getWorkflow(Number(p.id)))));

route("POST", "/api/workflows", async (req) => {
  const w = parseWorkflowBody(await body(req));
  const t = now();
  let id: number;
  try {
    id = Number(db.prepare(
      `INSERT INTO workflows (name, type_name, cwd, prompt, extra_args, env, schedule, enabled, timeout_sec, allow_overlap, target, config, next_run_at, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(w.name, w.type_name, w.cwd, w.prompt, JSON.stringify(w.extra_args), JSON.stringify(w.env), w.schedule,
      w.enabled ? 1 : 0, w.timeout_sec, w.allow_overlap ? 1 : 0, w.target, w.config, w.enabled ? computeNext(w.schedule) : null, t, t).lastInsertRowid);
  } catch (e: any) {
    if (String(e.message).includes("UNIQUE")) throw new ApiError(409, `workflow "${w.name}" already exists`);
    throw e;
  }
  return json(workflowOut(getWorkflow(id)), 201);
});

route("PUT", "/api/workflows/:id", async (req, p) => {
  const cur = getWorkflow(Number(p.id));
  const w = parseWorkflowBody(await body(req), cur);
  try {
    db.prepare(
      `UPDATE workflows SET name=?, type_name=?, cwd=?, prompt=?, extra_args=?, env=?, schedule=?, enabled=?, timeout_sec=?, allow_overlap=?, target=?, config=?, updated_at=? WHERE id=?`,
    ).run(w.name, w.type_name, w.cwd, w.prompt, JSON.stringify(w.extra_args), JSON.stringify(w.env), w.schedule,
      w.enabled ? 1 : 0, w.timeout_sec, w.allow_overlap ? 1 : 0, w.target, w.config, now(), cur.id);
  } catch (e: any) {
    if (String(e.message).includes("UNIQUE")) throw new ApiError(409, `workflow "${w.name}" already exists`);
    throw e;
  }
  refreshNextRun(getWorkflow(cur.id));
  return json(workflowOut(getWorkflow(cur.id)));
});

route("DELETE", "/api/workflows/:id", (_r, p) => {
  const cur = getWorkflow(Number(p.id));
  db.prepare("DELETE FROM workflows WHERE id = ?").run(cur.id);
  return json({ ok: true });
});

// Optional body {target}: run it somewhere else this once ("" = this machine).
route("POST", "/api/workflows/:id/run", async (req, p) => {
  const wf = getWorkflow(Number(p.id));
  const b = await body(req);
  const target = b.target === undefined ? wf.target : str(b.target, "target").trim();
  if (target) targetOf(target);
  return json(runOut(await runWorkflow(wf, "manual", target)), 201);
});

// ---- targets: where runs execute besides this machine (src/targets.ts)
function targetOf(name: string): TargetRow {
  try { return getTarget(name); } catch (e) { if (e instanceof TargetError) throw new ApiError(e.status, e.message); throw e; }
}
function asApi<T>(fn: () => T): T {
  try { return fn(); } catch (e) { if (e instanceof TargetError) throw new ApiError(e.status, e.message); throw e; }
}
function targetOut(t: TargetRow) {
  const used = db.query<{ n: number }, [string]>("SELECT COUNT(*) n FROM workflows WHERE target = ?").get(t.name)!.n;
  return { ...hydrate(t), workflows: used };
}
route("GET", "/api/targets", () => json({
  kinds: TARGET_KINDS, e2b_key: Boolean(process.env.E2B_API_KEY?.trim()),
  targets: db.query<TargetRow, []>("SELECT * FROM targets ORDER BY name").all().map(targetOut),
}));
route("GET", "/api/targets/:name", (_r, p) => json(targetOut(targetOf(p.name))));
route("POST", "/api/targets", async (req) => {
  const b = await body(req);
  const name = str(b.name, "name", { required: true }).trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,40}$/.test(name)) throw new ApiError(400, "name: letters, digits, . _ - (up to 41)");
  const kind = str(b.kind, "kind") || "e2b";
  const cfg = asApi(() => parseTargetConfig(kind, b.config ?? {}));
  const t = now();
  try {
    db.prepare("INSERT INTO targets (name, kind, config, created_at, updated_at) VALUES (?,?,?,?,?)").run(name, kind, JSON.stringify(cfg), t, t);
  } catch (e: any) {
    if (String(e.message).includes("UNIQUE")) throw new ApiError(409, `target "${name}" already exists`);
    throw e;
  }
  return json(targetOut(targetOf(name)), 201);
});
route("PUT", "/api/targets/:name", async (req, p) => {
  const cur = targetOf(p.name);
  const b = await body(req);
  const cfg = asApi(() => parseTargetConfig(cur.kind, b.config ?? {}, JSON.parse(cur.config || "{}")));
  db.prepare("UPDATE targets SET config = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(cfg), now(), cur.id);
  return json(targetOut(targetOf(cur.name)));
});
route("DELETE", "/api/targets/:name", (_r, p) => {
  const cur = targetOf(p.name);
  const used = db.query<{ n: number }, [string]>("SELECT COUNT(*) n FROM workflows WHERE target = ?").get(cur.name)!.n;
  if (used) throw new ApiError(409, `target is used by ${used} workflow(s)`);
  db.prepare("DELETE FROM targets WHERE id = ?").run(cur.id);
  return json({ ok: true });
});
route("POST", "/api/targets/:name/check", async (_r, p) => json(await checkTarget(targetOf(p.name))));

// ---- run configs: instructions, env (secrets) and Docker settings, attached to runs and workflows (src/configs.ts)
/** A config name from a request ("" / missing = none); it must exist. */
function configName(v: unknown): string | undefined {
  const name = str(v, "config").trim();
  if (!name) return undefined;
  configOf(name);
  return name;
}
/** A config body, with docker.args given as one string ("--memory 4g") split like extra_args. */
function configBody(b: any) {
  return typeof b?.docker?.args === "string" ? { ...b, docker: { ...b.docker, args: splitArgs(b.docker.args) } } : b;
}
function asApiCfg<T>(fn: () => T): T {
  try { return fn(); } catch (e) { if (e instanceof ConfigError || e instanceof PresetError) throw new ApiError(e.status, e.message); throw e; }
}
function configRowOf(name: string): ConfigRow {
  const r = db.query<ConfigRow, [string]>("SELECT * FROM configs WHERE name = ?").get(name);
  if (!r) throw new ApiError(404, `unknown config "${name}"`);
  return r;
}
route("GET", "/api/configs", async () => json({
  docker: await dockerStatus(),
  configs: db.query<ConfigRow, []>("SELECT * FROM configs ORDER BY name").all().map(configOut),
}));
route("GET", "/api/configs/:name", (_r, p) => json(configOut(configRowOf(p.name))));
route("GET", "/api/docker", async () => json(await dockerStatus(true)));
route("POST", "/api/configs", async (req) => {
  const b = await body(req);
  const name = str(b.name, "name", { required: true }).trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,40}$/.test(name)) throw new ApiError(400, "name: letters, digits, . _ - (up to 41)");
  const c = asApiCfg(() => parseConfig(configBody(b)));
  const t = now();
  try {
    db.prepare("INSERT INTO configs (name, description, instructions, env, docker, created_at, updated_at) VALUES (?,?,?,?,?,?,?)")
      .run(name, c.description, c.instructions, JSON.stringify(c.env), c.docker ? JSON.stringify(c.docker) : "", t, t);
  } catch (e: any) {
    if (String(e.message).includes("UNIQUE")) throw new ApiError(409, `config "${name}" already exists`);
    throw e;
  }
  return json(configOut(configRowOf(name)), 201);
});
route("PUT", "/api/configs/:name", async (req, p) => {
  const cur = configRowOf(p.name);
  const b = await body(req);
  const c = asApiCfg(() => parseConfig(configBody(b), rowToConfig(cur)));
  db.prepare("UPDATE configs SET description = ?, instructions = ?, env = ?, docker = ?, updated_at = ? WHERE id = ?")
    .run(c.description, c.instructions, JSON.stringify(c.env), c.docker ? JSON.stringify(c.docker) : "", now(), cur.id);
  return json(configOut(configRowOf(cur.name)));
});
route("DELETE", "/api/configs/:name", (_r, p) => {
  const cur = configRowOf(p.name);
  const used = db.query<{ n: number }, [string]>("SELECT COUNT(*) n FROM workflows WHERE config = ?").get(cur.name)!.n;
  if (used) throw new ApiError(409, `config is used by ${used} workflow(s)`);
  db.prepare("DELETE FROM configs WHERE id = ?").run(cur.id);
  return json({ ok: true });
});

// ---- presets: prompts a session starts with, and this machine's defaults (src/presets.ts)
const presetsOut = () => ({ presets: listPresets(), defaults: defaultPresets(), default_view: defaultView(), remote_control: remoteControlDefault() });
route("GET", "/api/presets", () => json(presetsOut()));
route("GET", "/api/presets/:name", (_r, p) => json(asApiCfg(() => getPreset(p.name))));
route("POST", "/api/presets", async (req) => {
  const b = await body(req);
  return json(asApiCfg(() => savePreset(str(b.name, "name", { required: true }).trim().toLowerCase(), b, { create: true })), 201);
});
route("PUT", "/api/presets/:name", async (req, p) => {
  const b = await body(req);
  return json(asApiCfg(() => savePreset(p.name, b)));
});
route("DELETE", "/api/presets/:name", (_r, p) => json({ ok: true, ...asApiCfg(() => deletePreset(p.name)) }));
/** Everything Settings shows: the preset defaults, and what a new session opens on the desktop. */
const settingsOut = () => {
  const { mode, from } = terminalMode();
  return { ...presetsOut(), terminal_mode: mode, terminal_mode_from: from, terminal_modes: TERMINAL_MODES, open_terminal: envTerminal() || "auto", platform: process.platform };
};
/**
 * This machine's settings: {default_presets: [...] | "a,b" | null, default_view: "chat" | "terminal" | null,
 * remote_control: true | false | null (claude's --remote-control on new interactive sessions),
 * terminal_mode: "managed" | "window" | "tab" | null (what a new session opens on this machine's desktop)}. A field
 * left out is unchanged; null goes back to the env default (LOFIWAVE_DEFAULT_PRESETS / LOFIWAVE_DEFAULT_VIEW /
 * LOFIWAVE_REMOTE_CONTROL / OPEN_TERMINAL). Unknown keys and bad values are refused, and then nothing is saved.
 */
const SETTINGS: Record<string, (v: any) => string> = {
  default_presets: (v) => asApiCfg(() => presetNames(v, "default_presets"))!.join(","),
  default_view: (v) => { if (v !== "chat" && v !== "terminal") throw new ApiError(400, `default_view must be "chat", "terminal" or null`); return v; },
  remote_control: (v) => { if (typeof v !== "boolean") throw new ApiError(400, "remote_control must be true, false or null"); return v ? "on" : "off"; },
  terminal_mode: (v) => { if (!isTerminalMode(v)) throw new ApiError(400, `terminal_mode must be one of ${TERMINAL_MODES.join(", ")}, or null`); return v; },
};
route("PUT", "/api/settings", async (req) => {
  const b = await body(req);
  const set = Object.entries(b ?? {}).filter(([, v]) => v !== undefined).map(([k, v]) => {
    if (!Object.hasOwn(SETTINGS, k)) throw new ApiError(400, `unknown setting "${k}"`);
    return [k, v === null ? null : SETTINGS[k](v)] as const;
  });
  for (const [k, v] of set) setSetting(k, v);
  return json(settingsOut());
});
route("GET", "/api/settings", () => json(settingsOut()));

// ---- runs
route("GET", "/api/runs", (_r, _p, url) => {
  const q = url.searchParams;
  const where: string[] = [];
  const params: any[] = [];
  if (q.get("workflow_id")) { where.push("workflow_id = ?"); params.push(Number(q.get("workflow_id"))); }
  if (q.get("status")) { where.push("status = ?"); params.push(q.get("status")); }
  if (q.get("type")) { where.push("type_name = ?"); params.push(q.get("type")); }
  if (q.get("trigger")) { where.push("trigger = ?"); params.push(q.get("trigger")); }
  if (q.get("group")) { where.push("json_extract(meta, '$.group') = ?"); params.push(q.get("group")); }
  if (q.get("parent_run")) { where.push("json_extract(meta, '$.parent_run') = ?"); params.push(int(q.get("parent_run"), "parent_run", 0)); }
  const limit = Math.min(int(q.get("limit"), "limit", 50), 500);
  const offset = int(q.get("offset"), "offset", 0);
  const sql = `SELECT * FROM runs ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY started_at DESC LIMIT ? OFFSET ?`;
  const rows = db.query<RunRow, any[]>(sql).all(...params, limit, offset);
  const total = db.query<{ n: number }, any[]>(`SELECT COUNT(*) n FROM runs ${where.length ? "WHERE " + where.join(" AND ") : ""}`).get(...params)!.n;
  return json({ total, limit, offset, runs: rows.map((r) => runOut(r, { withOutput: false })) });
});

route("GET", "/api/runs/:id", (_r, p) => json(runOut(getRun(Number(p.id)))));

// ---- groups (the runs started for one job, e.g. a controller and its workers)
route("GET", "/api/groups", () => {
  const rows = db.query<{ g: string; status: string; n: number; first: number; last: number }, []>(
    `SELECT json_extract(meta, '$.group') g, status, COUNT(*) n, MIN(started_at) first, MAX(started_at) last
     FROM runs WHERE json_extract(meta, '$.group') IS NOT NULL GROUP BY g, status`).all();
  const groups = new Map<string, { group: string; total: number; by_status: Record<string, number>; first_started_at: number; last_started_at: number }>();
  for (const r of rows) {
    const g = groups.get(r.g) ?? { group: r.g, total: 0, by_status: {}, first_started_at: r.first, last_started_at: r.last };
    g.total += r.n; g.by_status[r.status] = r.n;
    g.first_started_at = Math.min(g.first_started_at, r.first); g.last_started_at = Math.max(g.last_started_at, r.last);
    groups.set(r.g, g);
  }
  return json([...groups.values()].sort((a, b) => b.last_started_at - a.last_started_at));
});

// ---- files in a run's folder (paths relative to its cwd; see src/files.ts)
route("GET", "/api/runs/:id/files", (_r, p, url) => {
  const run = getRun(Number(p.id));
  const { root, abs, rel } = insidePath(run.cwd, url.searchParams.get("path") ?? "");
  if (!existsSync(abs)) throw new ApiError(404, `no such file in run ${run.id}: ${rel || "."}`);
  if (statSync(abs).isDirectory()) {
    if (bool(url.searchParams.get("archive"), false)) return archiveOf(root, rel);
    return json({ path: rel, type: "dir", ...listDir(abs, { recursive: bool(url.searchParams.get("recursive"), false) }) });
  }
  // An agent wrote this: never let it run as a page on the console's origin (HTML, SVG, scripts go out as plain text).
  const f = Bun.file(abs);
  return new Response(f, /html|svg|xml|javascript/.test(f.type) ? { headers: { "content-type": "text/plain; charset=utf-8" } } : undefined);
});
// Raw body → the file at ?path= (folders made as needed). A tar or tar.gz with ?extract=1 (or content-type gzip/tar) is unpacked into ?path= instead.
route("PUT", "/api/runs/:id/files", async (req, p, url) => {
  const run = getRun(Number(p.id));
  const path = url.searchParams.get("path") ?? "";
  const data = new Uint8Array(await req.arrayBuffer());
  const ct = req.headers.get("content-type") ?? "";
  const extract = url.searchParams.has("extract") ? bool(url.searchParams.get("extract"), false) : /gzip|x-tar|x-gtar/.test(ct);
  if (extract) return json(extractInto(run.cwd, path, data), 201);
  return json(writeFiles(run.cwd, [{ path, data }])[0], 201);
});
// What the run left in <cwd>/out/ (LOFIWAVE_OUT_DIR), small text files inlined.
route("GET", "/api/runs/:id/results", (_r, p) => {
  const run = getRun(Number(p.id));
  return json({ run_id: run.id, status: run.status, ...resultsOf(run.cwd) });
});

route("GET", "/api/runs/:id/log", (_r, p, url) => {
  const run = getRun(Number(p.id));
  const offset = int(url.searchParams.get("offset"), "offset", 0);
  if (url.searchParams.get("raw") === "1") {
    return new Response(Bun.file(run.log_path ?? ""), { headers: { "content-type": "text/plain; charset=utf-8" } });
  }
  return json({ id: run.id, status: run.status, ...readLogFrom(run.log_path, offset) });
});

route("POST", "/api/runs/:id/pin", async (req, p) => {
  const id = getRun(Number(p.id)).id;
  db.prepare("UPDATE runs SET pinned_at = ? WHERE id = ?").run(bool((await body(req)).pinned, true) ? now() : null, id);
  return json(runOut(getRun(id)));
});
route("POST", "/api/runs/:id/kill", async (_r, p, url) => json(runOut(await killRun(Number(p.id), bool(url.searchParams.get("force"), false)))));
// Put an idle claude session to sleep (its process ends, its conversation stays), or wake one up without a message:
// the answer is the run it goes on as. Sending a message wakes it too; killing a sleeping run ends it for good.
route("POST", "/api/runs/:id/sleep", async (_r, p) => json(runOut(await sleepRun(Number(p.id)))));
route("POST", "/api/runs/:id/wake", async (_r, p) => json(runOut(await wakeRun(Number(p.id)))));
// Body (optional): {presets: [...]} starts it again with these presets instead of the ones it had.
route("POST", "/api/runs/:id/restart", async (req, p) => {
  const b = await body(req);
  return json(runOut(await restartRun(Number(p.id), { presets: asApiCfg(() => presetNames(b.presets)) })), 201);
});

// ---- interactive runs (tmux): live screen + typing into it
route("GET", "/api/runs/:id/screen", async (_r, p, url) => json(await screenOf(getRun(Number(p.id)), int(url.searchParams.get("lines"), "lines", 200) || 200, int(url.searchParams.get("cols"), "cols", 0))));
route("GET", "/api/runs/:id/history", async (_r, p, url) => json(await historyOf(getRun(Number(p.id)), int(url.searchParams.get("lines"), "lines", 5000) || 5000)));
route("POST", "/api/runs/:id/keys", async (req, p) => {
  const b = await body(req);
  if (bool(b.enter, true) || strArray(b.keys, "keys").some((k) => /^(Enter|C-m)$/i.test(k))) noteSender(Number(p.id), actor.getStore(), "api");
  const r = await sendKeys(getRun(Number(p.id)), str(b.text, "text"), strArray(b.keys, "keys"), bool(b.enter, true));
  return json({ ok: true, ...r });
});
// A message to the agent, checked: {message_id, delivered: true|false|null (can't tell for this TUI), queued (it was
// mid-turn), attempts, sent_at}. GET …/messages/:message_id then says what became of it and gives the reply.
route("POST", "/api/runs/:id/message", async (req, p) => {
  const b = await body(req);
  const text = str(b.text, "text", { required: true });
  const run = await awake(getRun(Number(p.id))); // a sleeping session wakes for it, as a new run
  const mark = transcriptMark(run);
  noteSender(run.id, actor.getStore(), "api");
  const r = await sendMessage(run, text);
  const message_id = recordMessage(run, text, r, mark, actor.getStore() ?? "");
  return json({ message_id, ...r, run: runOut(getRun(run.id), { withOutput: false }) });
});
// Messages sent with POST …/message: where each is (sent, queued, answering, answered, removed) and the reply.
route("GET", "/api/runs/:id/messages", (_r, p, url) => json(runMessages(Number(p.id), Math.min(int(url.searchParams.get("limit"), "limit", 20) || 20, 200))));
// One message; ?wait=<seconds> (max 600) long-polls until it is answered (the turn that read it is over).
route("GET", "/api/runs/:id/messages/:mid", async (req, p, url) => {
  const wait = Math.min(int(url.searchParams.get("wait"), "wait", 0), 600);
  if (!wait) return json(messageStatus(Number(p.id), Number(p.mid)));
  const started = now();
  const { message, reached } = await waitForReply(Number(p.id), Number(p.mid), wait * 1000, req.signal);
  return json({ ...message, reached, timed_out: !reached, waited_ms: now() - started });
});
// Long-poll until the run is idle (turn over, waiting on a prompt, or ended), done (ended), or replied (the turn
// that read `message` is over), or `timeout` seconds pass (max 600).
route("GET", "/api/runs/:id/wait", async (req, p, url) => {
  const until = url.searchParams.get("until") || "idle";
  if (until !== "idle" && until !== "done" && until !== "replied") throw new ApiError(400, `until must be "idle", "done" or "replied"`);
  const timeout = Math.min(int(url.searchParams.get("timeout"), "timeout", 60), 600);
  const started = now();
  const id = getRun(Number(p.id)).id;
  if (until === "replied") {
    const mid = int(url.searchParams.get("message"), "message", 0);
    if (!mid) throw new ApiError(400, "until=replied needs message=<message_id> (from POST /message)");
    const { message, reached } = await waitForReply(id, mid, timeout * 1000, req.signal);
    return json({ ...runOut(getRun(id), { withOutput: false }), reached, timed_out: !reached, waited_ms: now() - started, message });
  }
  const after = int(url.searchParams.get("after"), "after", 0);
  const { run, reached } = await waitForRun(id, until, timeout * 1000, after, req.signal);
  return json({ ...runOut(run, { withOutput: false }), reached, timed_out: !reached, waited_ms: now() - started });
});

// ---- watches: lofiwave waits on something for a run and tells it when it happens (src/watches.ts)
const optInt = (v: unknown, field: string): number | undefined => {
  if (v === undefined || v === null || v === "") return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new ApiError(400, `${field} must be a non-negative number`);
  return n;
};
route("GET", "/api/watching", () => json(watching()));
route("GET", "/api/watches/stats", (_r, _p, url) => json(watchStats(Math.min(Math.max(int(url.searchParams.get("days"), "days", 30) || 30, 1), 365))));
route("GET", "/api/watches", (_r, _p, url) => json(listWatches({ run: int(url.searchParams.get("run"), "run", 0) || undefined, all: bool(url.searchParams.get("all"), false) })));
route("POST", "/api/watches", async (req) => {
  const b = await body(req);
  const run_id = optInt(b.run_id ?? req.headers.get("x-lofiwave-run"), "run_id");
  if (!run_id) throw new ApiError(400, "run_id is required (inside a lofiwave session it defaults to that session's run)");
  let at = b.at;
  if (typeof at === "string" && !/^\d+$/.test(at)) { at = Date.parse(at); if (!Number.isFinite(at)) throw new ApiError(400, "at must be Unix ms or an ISO time"); }
  const inSec = optInt(b.in_sec, "in_sec");
  const i: WatchInput = {
    run_id, label: str(b.label, "label"), until_exit: optInt(b.until_exit, "until_exit"), until_cmd: str(b.until_cmd, "until_cmd") || undefined,
    until_file: str(b.until_file, "until_file") || undefined, at: inSec !== undefined ? now() + inSec * 1000 : optInt(at, "at"),
    until_run: b.until_run === undefined || b.until_run === null ? undefined : String(b.until_run),
    progress_cmd: str(b.progress_cmd, "progress_cmd") || undefined, progress_file: str(b.progress_file, "progress_file") || undefined,
    every_sec: optInt(b.every_sec, "every_sec"), stall_sec: optInt(b.stall_sec, "stall_sec"), for_sec: optInt(b.for_sec, "for_sec"), message: str(b.message, "message"),
  };
  return json(getWatchOut(createWatch(i, actor.getStore() ?? "").id), 201);
});
route("GET", "/api/watches/:id", (_r, p) => json(getWatchOut(Number(p.id))));
route("DELETE", "/api/watches/:id", (_r, p) => json(cancelWatch(Number(p.id), actor.getStore() ?? "")));
route("POST", "/api/watches/:id/fire", (_r, p) => json(fireWatch(Number(p.id), actor.getStore() ?? "")));

// ---- sessions (reported by the agent's own hook; see scripts/claude-session-hook.sh)
route("GET", "/api/runs/:id/sessions", (_r, p) => json(sessionsOf(getRun(Number(p.id)).id)));

route("POST", "/api/runs/:id/sessions", async (req, p) => {
  const run = getRun(Number(p.id));
  const b = await body(req);
  const session_id = str(b.session_id, "session_id", { required: true }).trim();
  if (!/^[A-Za-z0-9_.-]+$/.test(session_id)) throw new ApiError(400, "session_id has unexpected characters");
  recordSession(run.id, { session_id, agent: str(b.agent, "agent") || "claude", cwd: str(b.cwd, "cwd"), transcript_path: str(b.transcript_path, "transcript_path"), model: str(b.model, "model"), source: str(b.source, "source") });
  return json(getSession(run.id, session_id), 201);
});

route("PUT", "/api/runs/:id/sessions/:sid", async (req, p) => {
  const run = getRun(Number(p.id));
  const s = getSession(run.id, p.sid);
  const b = await body(req);
  const ended = bool(b.ended, false);
  db.prepare("UPDATE sessions SET ended_at = ?, end_reason = ?, model = CASE WHEN ? != '' THEN ? ELSE model END WHERE id = ?")
    .run(ended ? now() : s.ended_at, str(b.reason, "reason") || s.end_reason, str(b.model, "model"), str(b.model, "model"), s.id);
  return json(getSession(run.id, p.sid));
});

// Reopen a recorded session interactively (tmux, with the type's resume_args: claude gets --remote-control so it appears in the Claude app).
// Body (optional): {presets: [...]} reopens it with these presets instead of the run's.
route("POST", "/api/runs/:id/sessions/:sid/resume", async (req, p) => {
  const b = await body(req);
  return json(runOut(await resumeSession(Number(p.id), p.sid, { presets: asApiCfg(() => presetNames(b.presets)) })), 201);
});
// Same, for a session the console did not start (e.g. a claude session seen on the Agents tab, or an id pasted in):
// {session_id, agent?, cwd?}. Without agent/cwd they come from the transcript on disk.
route("POST", "/api/sessions/resume", async (req) => {
  const b = await body(req);
  const session_id = sessionIdOf(b.session_id);
  let agent = str(b.agent, "agent"), cwd = str(b.cwd, "cwd");
  const found = !agent || !cwd ? locateSession(session_id, agent || undefined) : null;
  if (!agent) {
    if (!found) throw new ApiError(404, `no claude or codex session ${session_id} on this machine`);
    agent = found.agent;
  }
  cwd ||= found?.cwd ?? "";
  const replacePid = b.replace_pid === undefined ? undefined : Number(b.replace_pid);
  if (replacePid !== undefined && (!Number.isInteger(replacePid) || replacePid <= 1 || replacePid === process.pid)) throw new ApiError(400, "invalid replace_pid");
  return json(runOut(await resumeAgentSession({ agent, sessionId: session_id, cwd, terminal: str(b.terminal, "terminal"), replacePid })), 201);
});
// What a pasted session id points to (agent, folder, title), before resuming it. ?agent= narrows the search.
route("GET", "/api/sessions/:sid", (_r, p, url) => {
  const sid = sessionIdOf(p.sid);
  const found = locateSession(sid, url.searchParams.get("agent") || undefined);
  if (!found) throw new ApiError(404, `no claude or codex session ${sid} on this machine`);
  return json(found);
});

// The raw transcript (Claude Code writes JSONL under ~/.claude/projects/..., codex under ~/.codex/sessions/...). Only paths under the home dir are served.
function transcriptOf(runId: string, sid: string): string {
  const s = sessionsOf(getRun(Number(runId)).id).find((x) => x.session_id === sid);
  if (!s) throw new ApiError(404, `session ${sid} not found on run ${runId}`);
  if (!s.transcript_path) throw new ApiError(404, "no transcript path recorded for this session");
  if (!s.transcript_path.startsWith(homedir() + "/")) throw new ApiError(403, "transcript path is outside the home directory");
  if (!existsSync(s.transcript_path)) throw new ApiError(404, `transcript not found on disk: ${s.transcript_path}`);
  return s.transcript_path;
}
route("GET", "/api/runs/:id/sessions/:sid/transcript", (_r, p) =>
  new Response(Bun.file(transcriptOf(p.id, p.sid)), { headers: { "content-type": "text/plain; charset=utf-8" } }));
// The same conversation, readable: [{role: user|assistant|tool, text, at}], newest `limit` (default 500).
route("GET", "/api/runs/:id/sessions/:sid/messages", (_r, p, url) =>
  json(transcriptMessages(transcriptOf(p.id, p.sid), int(url.searchParams.get("limit"), "limit", 500) || 500)));

// ---- chat view (read-only, from the transcript; the live updates come over the /chat WebSocket, see src/chat)
// GET …/chat?before=<ordinal>: the turns before what the browser has. GET …/chat/blob?ref=: an image or a long output.
// GET …/chat/subagent/:agent: a subagent's own conversation. GET …/chat/file?path=[&raw=1|&download=1]: a file as it is on disk
// now, for the files panel; POST …/chat/paths {paths}: which paths in Claude's text are files to link (see src/chat/files.ts).
// The same exist for any session by id.
for (const [prefix, kind] of [["/api/runs/:id", "run"], ["/api/sessions/:id", "session"]] as const) {
  route("GET", `${prefix}/chat`, (_r, p, url) => json(chatEarlier(kind, p.id, int(url.searchParams.get("before"), "before", Number.MAX_SAFE_INTEGER))));
  route("GET", `${prefix}/chat/blob`, (_r, p, url) => chatBlob(kind, p.id, str(url.searchParams.get("ref") ?? undefined, "ref", { required: true }), url.searchParams.get("agent") ?? ""));
  route("GET", `${prefix}/chat/subagent/:agent`, (_r, p) => json(chatSubagent(kind, p.id, p.agent)));
  route("GET", `${prefix}/chat/file`, (_r, p, url) => chatFile(chatCwd(kind, p.id), str(url.searchParams.get("path") ?? undefined, "path", { required: true }), url.searchParams.get("raw") === "1", url.searchParams.get("download") === "1"));
  route("POST", `${prefix}/chat/paths`, async (req, p) => json(await chatPaths(chatCwd(kind, p.id), strArray((await body(req)).paths, "paths"), chatItems(kind, p.id), `${kind}:${p.id}`)));
}

// ---- chat composer (runs only: it types into the run's tmux pane, see src/chat/input.ts)
// POST …/chat/send {text, files: [upload ids], draft?: "replace"|"append"}: 409 with {draft} when the terminal has an unsent draft.
// Conversation search for ccx on other machines (`ccx search … -m <this machine>`): this machine's ccx, plus each session's user.
// The console token is the machine's owner and finds everything; everyone else finds what CCX_SHARE lets them.
const ccxOwner = () => actor.getStore() === TOKEN_ACTOR;
route("GET", "/api/ccx", () => json(ccxStatus()));
route("GET", "/api/ccx/search", async (_r, _p, url) => json(await ccxSearch(url, ccxOwner())));
route("GET", "/api/ccx/sessions", async (_r, _p, url) => json(await ccxSessions(url, ccxOwner())));
route("GET", "/api/ccx/show", async (_r, _p, url) => json(await ccxShow(url, ccxOwner())));

route("POST", "/api/runs/:id/chat/send", async (req, p) => {
  const b = await body(req);
  const draft = str(b.draft, "draft");
  if (draft && draft !== "replace" && draft !== "append") throw new ApiError(400, `draft must be "replace" or "append"`);
  const text = str(b.text, "text");
  const id = (await awake(getRun(Number(p.id)))).id; // a sleeping session wakes for it, as a new run
  noteSender(id, actor.getStore(), "chat");
  const r = await chatSend(id, { text, files: strArray(b.files, "files"), draft: draft as "replace" | "append" | "" });
  return json({ ...r, run_id: id, opens_menu: opensMenu(text) });
});
route("POST", "/api/runs/:id/chat/interrupt", async (_r, p) => json(await chatInterrupt(Number(p.id))));
route("GET", "/api/runs/:id/chat/screen", async (_r, p, url) => json(await chatScreen(Number(p.id), int(url.searchParams.get("lines"), "lines", 20))));
route("GET", "/api/runs/:id/chat/commands", (_r, p) => json(chatCommands(Number(p.id))));
route("POST", "/api/runs/:id/uploads", async (req, p, url) => json(await chatUpload(Number(p.id), req, url.searchParams.get("name") ?? ""), 201));

// ---- approvals (see src/chat/approvals.ts): Claude's PermissionRequest hook is held open until the browser answers
// POST …/chat/requests/:rid {decision: "allow"|"deny", suggestion?, answers?, mode?, message?}; 409 once it's gone.
route("GET", "/api/runs/:id/chat/requests", (_r, p) => json({ requests: requestsFor(getRun(Number(p.id)).id) }));
route("POST", "/api/runs/:id/chat/requests/:rid", async (req, p) => {
  const b = await body(req);
  const answers = b.answers;
  if (answers !== undefined && (typeof answers !== "object" || answers === null || Array.isArray(answers) || Object.values(answers).some((v) => typeof v !== "string")))
    throw new ApiError(400, "answers must be an object of question → answer strings");
  const suggestion = int(b.suggestion, "suggestion", -1);
  return json(answerRequest(Number(p.id), p.rid, {
    decision: str(b.decision, "decision", { required: true }) as "allow" | "deny",
    suggestion: suggestion < 0 ? undefined : suggestion, answers, mode: str(b.mode, "mode"), message: str(b.message, "message"),
  }));
});
// Claude calls this (the run's env has the token and run id). It answers when someone decides, or with {} to leave it to the TUI.
route("POST", "/api/hooks/permission", async (req) => json(await permissionHook(req, await body(req))));

// ---- live polish (see src/chat/live.ts): streaming text, usage, and per-turn git checkpoints
// Hooks: MessageDisplay → /api/hooks/message (answered at once), UserPromptSubmit and Stop → /api/hooks/turn, and the
// statusline script → /api/hooks/statusline. All reply {}.
route("POST", "/api/hooks/message", async (req) => { messageHook(req, await body(req)); return json({}); });
route("POST", "/api/hooks/turn", async (req) => { await turnHook(req, await body(req)); return json({}); });
route("POST", "/api/hooks/statusline", async (req) => { statuslineHook(req, await body(req)); return json({}); });
// GET …/chat/changes?prompt=: what a turn changed in git, per file. GET …/chat/changes/file?prompt=&path=: one file's diff.
route("GET", "/api/runs/:id/chat/changes", async (_r, p, url) => {
  const c = await turnChanges(getRun(Number(p.id)).id, str(url.searchParams.get("prompt") ?? undefined, "prompt", { required: true }));
  if (!c) throw new ApiError(404, "no checkpoints for that turn (the run isn't in a git repo, or it started before checkpoints)");
  return json(c);
});
route("GET", "/api/runs/:id/chat/changes/file", async (_r, p, url) => {
  const d = await turnFileDiff(getRun(Number(p.id)).id, str(url.searchParams.get("prompt") ?? undefined, "prompt", { required: true }), str(url.searchParams.get("path") ?? undefined, "path", { required: true }));
  if (!d) throw new ApiError(404, "no diff for that file in that turn");
  return json(d);
});

route("DELETE", "/api/runs/:id", async (_r, p) => {
  const run = getRun(Number(p.id));
  if (run.status === "running") throw new ApiError(409, "kill the run before deleting it");
  await dropCheckpoints(run.id); // before the rows cascade away: it reads them to delete the refs
  db.prepare("DELETE FROM runs WHERE id = ?").run(run.id);
  deleteUploads(run.id);
  if (run.log_path) { try { await Bun.file(run.log_path).delete(); } catch { /* already gone */ } }
  return json({ ok: true });
});

// ---------------------------------------------------------------- server

function baseUrl(req: Request): string {
  const host = req.headers.get("host") ?? `${config.host}:${config.port}`;
  const proto = req.headers.get("x-forwarded-proto") ?? "http";
  return `${proto}://${host}`;
}

const PUBLIC_API = new Set(["GET /api", "GET /api/", "GET /api/docs", "GET /api/auth", "POST /api/login", "POST /api/logout", "GET /api/auth/google/start", "GET /api/auth/google/callback"]);

/** On every response: no framing (clickjacking a console that kills processes), and no Referer, since links can carry ?token=. */
function harden(res: Response): Response {
  res.headers.set("x-frame-options", "DENY");
  res.headers.set("content-security-policy", "frame-ancestors 'none'");
  res.headers.set("referrer-policy", "no-referrer");
  res.headers.set("x-content-type-options", "nosniff");
  return res;
}

async function serveStatic(pathname: string): Promise<Response> {
  const rel = pathname === "/" ? "/index.html" : pathname;
  if (rel.includes("..")) return new Response("not found", { status: 404 });
  const file = Bun.file(join(PUBLIC_DIR, rel));
  if (!(await file.exists())) return new Response("not found", { status: 404 });
  return new Response(file, { headers: { "cache-control": "no-cache" } });
}

/** The socket peer of each request, for login throttling. */
const peers = new WeakMap<Request, string>();
/** The client's address: the socket peer, or, behind a reverse proxy on this machine (Caddy), the X-Forwarded-For it set. */
function clientIp(req: Request): string {
  const peer = peers.get(req) ?? "";
  const fwd = req.headers.get("x-forwarded-for");
  if (fwd && /^(127\.|::1$|::ffff:127\.)/.test(peer)) return fwd.split(",").at(-1)!.trim();
  return peer;
}

type WsData = TtyData | ChatData;
const isChat = (ws: ServerWebSocket<WsData>): ws is ServerWebSocket<ChatData> => (ws.data as ChatData).kind === "chat";

const server = Bun.serve<WsData>({
  hostname: config.host,
  port: config.port,
  async fetch(req, srv) {
    peers.set(req, srv.requestIP(req)?.address ?? "");
    const path = new URL(req.url).pathname;
    // A held approval stays open with nothing sent until someone answers: no idle timeout for it.
    if (path === "/api/hooks/permission") srv.timeout(req, 0);
    // A long-poll sends nothing until it answers: don't let the idle timeout (10s by default) cut it off.
    if (/^\/api\/runs\/\d+\/wait\/?$/.test(path)) srv.timeout(req, 0);
    // Waking a sleeping session (a message does it too) takes as long as claude takes to start.
    if (/^\/api\/runs\/\d+\/(wake|sleep|message|chat\/send)\/?$/.test(path)) srv.timeout(req, 120);
    const ws = req.headers.get("upgrade")?.toLowerCase() === "websocket";
    const tty = ws && path.match(/^\/api\/runs\/(\d+)\/tty$/);
    const chat = ws && path.match(/^\/api\/(runs|sessions)\/([^/]+)\/chat$/);
    if (tty || chat) {
      const r = upgradeSocket(req, srv, (url, who) => tty ? ttyFor(Number(tty[1]), url, who) : chatFor(chat![1] === "runs" ? "run" : "session", decodeURIComponent(chat![2]), who));
      return r ? harden(r) : undefined;
    }
    return harden(await handle(req));
  },
  websocket: {
    open: (ws) => (isChat(ws) ? chatSocket.open(ws) : ttySocket.open(ws as ServerWebSocket<TtyData>)),
    message: (ws, msg) => (isChat(ws) ? chatSocket.message() : ttySocket.message(ws as ServerWebSocket<TtyData>, msg)),
    close: (ws) => (isChat(ws) ? chatSocket.close(ws) : ttySocket.close(ws as ServerWebSocket<TtyData>)),
  },
});

/**
 * The WebSockets: GET /api/runs/:id/tty, a live terminal on an interactive run (see src/tty.ts), and
 * GET /api/runs/:id/chat or /api/sessions/:sid/chat, the chat view's live feed (see src/chat). Returns a Response
 * only on failure.
 */
function upgradeSocket(req: Request, srv: Bun.Server<WsData>, make: (url: URL, who: string) => WsData): Response | undefined {
  const url = new URL(req.url);
  const who = identify(req, url);
  if (!who) return json({ error: "unauthorized" }, 401);
  // Browsers send Origin on every WebSocket and don't apply CORS to it: refuse other sites' pages outright.
  const origin = req.headers.get("origin");
  if (origin) { try { if (new URL(origin).host !== req.headers.get("host")) return json({ error: "cross-origin socket refused" }, 403); } catch { return json({ error: "bad origin" }, 403); } }
  touch(who);
  let data: WsData;
  try { data = make(url, who); } catch (e: any) { return json({ error: e.message }, e instanceof ApiError ? e.status : 500); }
  return srv.upgrade(req, { data }) ? undefined : json({ error: "websocket upgrade failed" }, 400);
}

async function handle(req: Request): Promise<Response> {
  const url = new URL(req.url);
  if (url.pathname === "/docs") return serveStatic("/docs.html");
  if (!url.pathname.startsWith("/api")) return serveStatic(url.pathname);
  const who = identify(req, url);
  if (!who && !PUBLIC_API.has(`${req.method} ${url.pathname}`)) return json({ error: "unauthorized" }, 401);
  if (who) touch(who);
  return who ? actor.run(who, () => dispatch(req, url)) : dispatch(req, url);
}

async function dispatch(req: Request, url: URL): Promise<Response> {
  try {
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = url.pathname.match(r.pattern);
      if (!m) continue;
      const params: Record<string, string> = {};
      r.keys.forEach((k, i) => (params[k] = decodeURIComponent(m[i + 1])));
      return await r.handler(req, params, url);
    }
    return json({ error: `no route for ${req.method} ${url.pathname}` }, 404);
  } catch (e: any) {
    if (e instanceof ApiError) return json({ error: e.message, ...e.extra }, e.status);
    console.error(`[api] ${req.method} ${url.pathname}`, e);
    return json({ error: e?.message ?? "internal error" }, 500);
  }
}

// After every other hook (src/autopilot's), so lofiwave's own lines and `lw` on the PATH compose with them.
registerLw();
// ccx (conversation search) on every machine: installed by lofiwave when missing, in the background.
void ensureCcx(join(config.dataDir, "bin"));
startScheduler();
startQueue();
startTokenIndex();
startWatches();
console.log(`lofiwave listening on http://${server.hostname}:${server.port}  (data: ${config.dataDir})`);
if (config.tokenGenerated) {
  // First start: hand the person a link that logs the browser in (the UI keeps the token and drops it from the URL).
  // Only this once, since service logs may be readable by others; later starts just say where the token is.
  const host = ["0.0.0.0", "::"].includes(config.host) ? "127.0.0.1" : config.host;
  console.log(`generated an access token (kept in ${config.tokenFile}); open:\n  http://${host}:${config.port}/#token=${config.authToken}`);
} else if (config.tokenFile) {
  console.log(`access token: ${config.tokenFile}`);
}
if (!["127.0.0.1", "::1", "localhost"].includes(config.host)) console.log(`note: HOST=${config.host} — reachable from other machines on this network (token required)`);
if (config.password) console.log("password login: on (name + PASSWORD)");
if (googleLogin()) console.log(`Google sign-in: on (${config.google.allowed.join(", ")}${config.google.redirectUri ? ` · via ${config.google.redirectUri}` : ""})`);
else if (config.google.clientId && !config.google.allowed.length) console.warn("Google sign-in: off until GOOGLE_ALLOWED says who may sign in (e.g. GOOGLE_ALLOWED=example.com)");

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => { console.log(`\n${sig} received, shutting down (managed processes keep running)`); server.stop(true); process.exit(0); });
}
