// /api/ccx against a scratch lofiwave with team login on and a stand-in ccx (test/fake-ccx): the arguments ccx gets,
// who each session belongs to, the user filter, and which files `show` will read.
import { test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { userInfo } from "node:os";

const ROOT = resolve(import.meta.dir, "..");
const TOKEN = "test-token-ccx";
const ME = userInfo().username;
// dana started one in the console, her API key started another, and one comes from a terminal.
const DANA = "11111111-1111-4111-8111-111111111111", KEYED = "22222222-2222-4222-8222-222222222222", TERMINAL = "33333333-3333-4333-8333-333333333333";

let tmp = "", base = "";
let server: Bun.Subprocess | null = null;
let serverEnv: Record<string, string> = {};
let dana: Record<string, string> = {}, key: Record<string, string> = {};

const call = async (method: string, path: string, auth: Record<string, string>, body?: any) => {
  const res = await fetch(`${base}/api${path}`, { method, headers: { ...auth, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, data: (await res.json()) as any, cookie: res.headers.get("set-cookie")?.split(";")[0] ?? "" };
};
const token = { authorization: `Bearer ${TOKEN}` };
const get = async (path: string) => (await call("GET", path, token)).data;

beforeAll(async () => {
  tmp = mkdtempSync("/tmp/lwc-");
  for (const d of ["home/.claude/projects/-work", "home/.pi/agent/sessions/--work--", "data", "work"]) mkdirSync(join(tmp, d), { recursive: true });
  writeFileSync(join(tmp, "home/.claude/projects/-work/sub.jsonl"), "{}\n");
  writeFileSync(join(tmp, `home/.pi/agent/sessions/--work--/2026-12-25T02-06-02-832Z_${TERMINAL}.jsonl`), "{}\n");
  writeFileSync(join(tmp, "home/secret.jsonl"), "{}\n");
  const port = 20000 + Math.floor(Math.random() * 20000);
  base = `http://127.0.0.1:${port}`;
  const env = { ...process.env as Record<string, string>, HOME: join(tmp, "home"), DATA_DIR: join(tmp, "data"), PORT: String(port), HOST: "127.0.0.1",
    AUTH_TOKEN: TOKEN, OPEN_TERMINAL: "none", PASSWORD: "pw", MIN_FREE_MEM_MB: "0", CCX_BIN: join(ROOT, "test", "fake-ccx", "ccx"), FAKE_CCX_SESSIONS: [TERMINAL, DANA, KEYED].join(",") };
  delete env.CLAUDE_CONFIG_DIR; delete env.CCX_CLAUDE_DIRS; delete env.PI_CODING_AGENT_DIR; delete env.PI_CODING_AGENT_SESSION_DIR; delete env.CCX_PI_DIRS;
  serverEnv = env;
  server = Bun.spawn(["bun", "run", join(ROOT, "src", "server.ts")], { cwd: ROOT, env, stdout: "ignore", stderr: "inherit" });
  for (let i = 0; i < 80; i++) { if ((await call("GET", "/health", token).catch(() => null))?.status === 200) break; await Bun.sleep(250); }

  await call("POST", "/process-types", token, { name: "nap", kind: "app", command: "sleep", args: ["30"] });
  // Signed in like the console's own pages: the cookie, and an Origin that is this console.
  dana = { cookie: (await call("POST", "/login", {}, { name: "Dana K", password: "pw" })).cookie, origin: base };
  key = { authorization: `Bearer ${(await call("POST", "/keys", dana, { name: "bot" })).data.key}` };
  for (const [auth, session_id] of [[dana, DANA], [key, KEYED]] as const) {
    const run = (await call("POST", "/processes", auth, { type: "nap", cwd: join(tmp, "work") })).data;
    await call("POST", `/runs/${run.id}/sessions`, token, { session_id });
  }
}, 30_000);

afterAll(async () => {
  server?.kill();
  await server?.exited;
  rmSync(tmp, { recursive: true, force: true });
});

test("status names the machine and the users its sessions have", async () => {
  const s = await get("/ccx");
  expect(s.available).toBe(true);
  expect(s.os_user).toBe(ME);
  expect(s.users.sort()).toEqual([ME, "Dana K"].sort());
});

test("search passes ccx's filters through and says whose each hit is", async () => {
  const r = await get(`/ccx/search?q=${encodeURIComponent("--tool deploy")}&project=api&since=2w&kind=user&main=1&limit=3`);
  expect(r.results.map((h: any) => h.user)).toEqual([ME, "Dana K", "Dana K"]);
  // The query comes after `--`, so one that looks like an option is still the query.
  expect(r.results[0].args).toEqual(["search", "--project=api", "--since=2w", "--kind=user", "--main", "--limit=3", "--json", "--", "--tool deploy"]);
});

test("user= keeps that person's hits, in ccx's order, looking past the first page", async () => {
  const dana = await get("/ccx/search?q=x&limit=150&user=dana");
  expect(dana.results.length).toBe(150);
  expect(dana.results.every((h: any) => h.user === "Dana K")).toBe(true);
  expect(dana.results.slice(0, 3).map((h: any) => h.line)).toEqual([2, 3, 5]);
  const mine = await get(`/ccx/search?q=x&limit=5&user=${ME}`);
  expect(mine.results.map((h: any) => h.session)).toEqual(Array(5).fill(TERMINAL));
  expect((await get("/ccx/search?q=x&user=nobody")).results).toEqual([]);
});

test("sessions carry their user and take the same filter", async () => {
  expect((await get("/ccx/sessions")).sessions.map((s: any) => [s.session, s.user])).toEqual([[TERMINAL, ME], [DANA, "Dana K"], [KEYED, "Dana K"]]);
  expect((await get("/ccx/sessions?user=Dana%20K&query=fix")).sessions.map((s: any) => s.session)).toEqual([DANA, KEYED]);
});

test("show reads a session or a transcript file, nothing else, and returns all of a large slice", async () => {
  const s = await get(`/ccx/show?target=${DANA.slice(0, 8)}&line=12&context=3&full=1`);
  expect(s.args).toEqual(["show", "--line=12", "--context=3", "--full", "--json", "--", DANA.slice(0, 8)]);
  expect(s.blocks[0].text.length).toBe(200_000);
  const sub = join(tmp, "home/.claude/projects/-work/sub.jsonl");
  const piFile = join(tmp, `home/.pi/agent/sessions/--work--/2026-12-25T02-06-02-832Z_${TERMINAL}.jsonl`);
  expect((await call("GET", `/ccx/show?target=${encodeURIComponent(sub)}`, token)).status).toBe(200);
  expect((await call("GET", `/ccx/show?target=${encodeURIComponent(piFile)}`, token)).status).toBe(200);
  expect((await call("GET", `/ccx/show?target=${encodeURIComponent(join(tmp, "home/secret.jsonl"))}`, token)).status).toBe(403);
  expect((await call("GET", `/ccx/show?target=${encodeURIComponent(join(tmp, "home/.claude/projects/-work/../../../secret.jsonl"))}`, token)).status).toBe(403);
  expect((await call("GET", `/ccx/show?target=${encodeURIComponent(join(tmp, "home/.pi/agent/sessions/--work--/../../../../secret.jsonl"))}`, token)).status).toBe(403);
  expect((await call("GET", `/ccx/show?target=${encodeURIComponent("/etc/passwd")}`, token)).status).toBe(403);
});

test("ccx's refusal comes back as a 400 with its message, a missing q too, and nothing is left behind", async () => {
  const bad = await call("GET", "/ccx/search?q=boom", token);
  expect(bad.status).toBe(400);
  expect(bad.data.error).toContain("syntax error");
  expect((await call("GET", "/ccx/search", token)).status).toBe(400);
  expect((await call("GET", "/ccx/search?q=x", {})).status).toBe(401);
  expect(readdirSync(join(tmp, "data", "ccx"))).toEqual([]);
});

test("the team finds everything on a shared console, and only what was picked on a personal one", async () => {
  // Team login is on here, so sharing defaults to all.
  expect((await call("GET", "/ccx", key)).data.sharing).toBe("all");
  expect((await call("GET", "/ccx/search?q=x&limit=3", dana)).data.results.map((h: any) => h.session)).toEqual([TERMINAL, DANA, KEYED]);
  expect((await call("GET", `/ccx/show?target=${TERMINAL}`, key)).status).toBe(200);

  // The same console as a personal machine (the same data dir, so the same key and sessions).
  server?.kill();
  await server?.exited;
  const picked = join(tmp, "picked");
  server = Bun.spawn(["bun", "run", join(ROOT, "src", "server.ts")], { cwd: ROOT, env: { ...serverEnv, CCX_SHARE: "picked", FAKE_CCX_SHARED_FILE: picked }, stdout: "ignore", stderr: "inherit" });
  for (let i = 0; i < 80; i++) { if ((await call("GET", "/health", token).catch(() => null))?.status === 200) break; await Bun.sleep(250); }
  const sub = join(tmp, `home/.claude/projects/-work/${TERMINAL}/subagents`);
  mkdirSync(sub, { recursive: true });
  writeFileSync(join(sub, "agent-1.jsonl"), "{}\n");
  const find = async (who: Record<string, string>) => (await call("GET", "/ccx/search?q=x&limit=4", who)).data.results.map((h: any) => h.session);
  const showOf = async (target: string) => (await call("GET", `/ccx/show?target=${encodeURIComponent(target)}`, key)).status;

  const piFile = join(tmp, `home/.pi/agent/sessions/--work--/2026-12-25T02-06-02-832Z_${TERMINAL}.jsonl`);
  // Nothing is shared to begin with, sessions lofiwave started included; the owner still finds all of it.
  expect((await call("GET", "/ccx", key)).data.sharing).toBe("picked");
  expect(await find(key)).toEqual([]);
  expect((await call("GET", "/ccx/sessions", dana)).data.sessions).toEqual([]);
  for (const target of [TERMINAL, DANA.slice(0, 4), join(sub, "agent-1.jsonl"), join(tmp, "home/.claude/projects/-work/sub.jsonl"), piFile]) expect(await showOf(target)).toBe(404);
  expect(await find(token)).toEqual([TERMINAL, DANA, KEYED, TERMINAL]);
  expect((await call("GET", `/ccx/show?target=${TERMINAL}`, token)).status).toBe(200);

  // One picked: that one, and its subagents, and no other.
  writeFileSync(picked, TERMINAL + "\n");
  expect(await find(key)).toEqual(Array(4).fill(TERMINAL));
  expect((await call("GET", "/ccx/sessions", dana)).data.sessions.map((s: any) => s.session)).toEqual([TERMINAL]);
  expect(await showOf(TERMINAL.slice(0, 8))).toBe(200);
  expect(await showOf(join(sub, "agent-1.jsonl"))).toBe(200);
  expect(await showOf(piFile)).toBe(200);
  expect(await showOf(DANA)).toBe(404);
  expect((await call("GET", "/ccx/search?q=x&user=dana", key)).data.results).toEqual([]);
  expect((await call("GET", "/ccx/search?q=x", {})).status).toBe(401);
}, 30_000);
