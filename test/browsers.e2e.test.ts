// Cloud browsers against a stand-in for Kernel: off by default, on only with a key Kernel accepts, the key never in an
// answer, other people's browsers out of reach, and a no-submit browser that can't be talked out of it.
import { test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

const ROOT = resolve(import.meta.dir, ".."), TOKEN = "test-token-browsers", KEY = "sk_good-kernel-key-000000";
let tmp = "", base = "", server: Bun.Subprocess | null = null, fake: ReturnType<typeof Bun.serve>;
const browsers = new Map<string, any>([["someone-elses", { session_id: "someone-elses", created_at: "", timeout_seconds: 60, tags: {} }]]);
const profiles: any[] = [], codes: string[] = [], deleted: string[] = [];
let made = 0, answer: any = { success: true, result: { url: "https://x.test/", title: "X", page: "- button [ref=e2]" } };

const call = async (method: string, path: string, body?: any) => {
  const res = await fetch(`${base}/api${path}`, { method, headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", "x-lofiwave-run": "7" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  expect(text).not.toContain(KEY);
  return { status: res.status, data: JSON.parse(text) };
};

beforeAll(async () => {
  fake = Bun.serve({ port: 0, async fetch(req) {
    const p = new URL(req.url).pathname, m = req.method;
    if (req.headers.get("authorization") !== `Bearer ${KEY}`) return Response.json({ message: "bad key" }, { status: 401 });
    if (p === "/browsers" && m === "GET") return Response.json([...browsers.values()]);
    if (p === "/browsers" && m === "POST") { const b = { ...(await req.json() as any), session_id: `sess-${++made}`, cdp_ws_url: `wss://cdp.test/sess-${made}`, created_at: "now" }; browsers.set(b.session_id, b); return Response.json(b); }
    if (p === "/profiles" && m === "GET") return Response.json(profiles);
    if (p === "/profiles") { profiles.push(await req.json()); return Response.json({}, { status: 201 }); }
    if (p.endsWith("/live_view")) return Response.json({ url: `https://live.test/${p.split("/")[2]}`, expires_at: "soon", scope: "control" });
    if (p.endsWith("/playwright/execute")) { codes.push((await req.json() as any).code); return Response.json(answer); }
    const id = p.split("/")[2];
    if (m === "DELETE") { deleted.push(id); browsers.delete(id); return new Response(null, { status: 204 }); }
    return browsers.has(id) ? Response.json(browsers.get(id)) : Response.json({ message: "no such browser" }, { status: 404 });
  } });
  tmp = mkdtempSync(join(tmpdir(), "lofiwave-browsers-"));
  for (const d of ["home", "data", "tmux"]) mkdirSync(join(tmp, d));
  const port = 20000 + Math.floor(Math.random() * 20000);
  base = `http://127.0.0.1:${port}`;
  const env: Record<string, string> = { ...(process.env as Record<string, string>) };
  delete env.TMUX; delete env.TMUX_PANE;
  Object.assign(env, { HOME: join(tmp, "home"), XDG_CONFIG_HOME: join(tmp, "home"), DATA_DIR: join(tmp, "data"), TMUX_TMPDIR: join(tmp, "tmux"), PORT: String(port), HOST: "127.0.0.1", AUTH_TOKEN: TOKEN, PASSWORD: "", LOFIWAVE_CCX: "off", KERNEL_BASE_URL: `http://127.0.0.1:${fake.port}` });
  delete env.LOFIWAVE_KEYS_KEY; delete env.LOFIWAVE_KEYS_KEY_FILE;
  server = Bun.spawn(["bun", "run", join(ROOT, "src", "server.ts")], { cwd: ROOT, env, stdout: "ignore", stderr: "inherit" });
  const end = Date.now() + 20_000;
  while (!(await fetch(`${base}/api/health`, { headers: { authorization: `Bearer ${TOKEN}` } }).catch(() => null))?.ok) { if (Date.now() > end) throw new Error("server didn't start"); await Bun.sleep(100); }
}, 30_000);
afterAll(async () => { server?.kill(); await server?.exited; fake?.stop(true); if (tmp) rmSync(tmp, { recursive: true, force: true }); });

test("off by default, and a key Kernel refuses is not kept", async () => {
  expect((await call("GET", "/browsers")).data).toMatchObject({ on: false, browsers: [] });
  expect((await call("POST", "/browsers", { url: "x.test" })).status).toBe(409);
  expect((await call("PUT", "/browsers/setup", { value: "sk_wrong-key-0000000000" })).status).toBe(400);
  expect((await call("GET", "/browsers")).data).toMatchObject({ on: false, keys: [] });
});

test("on with a good key; only lofiwave's browsers are listed or reachable", async () => {
  expect((await call("PUT", "/browsers/setup", { value: KEY })).data).toMatchObject({ on: true, key: "kernel", browsers: [] });
  const o = await call("POST", "/browsers", { url: "x.test", profile: "x.test" });
  expect(o).toMatchObject({ status: 201, data: { run: 7, profile: "x.test", no_submit: false, title: "X" } });
  expect((await call("GET", "/browsers")).data.browsers.map((b: any) => b.id)).toEqual([o.data.id]);
  expect((await call("POST", "/browsers/someone-elses/act", { do: "read" })).status).toBe(404);
  expect((await call("DELETE", "/browsers/someone-elses")).status).toBe(404);
  expect(deleted).toEqual([]);
  expect((await call("POST", "/browsers", { url: "file:///etc/passwd" })).status).toBe(400);
});

test("a no-submit browser checks the real label, and has no keys or scripts", async () => {
  const { data } = await call("POST", "/browsers", { url: "x.test", no_submit: true });
  for (const a of [{ do: "js", code: "1" }, { do: "press", key: "Enter" }, { do: "fill", ref: "e2", text: "x\n" }]) expect((await call("POST", `/browsers/${data.id}/act`, a)).status).toBe(403);
  const was = answer; answer = { success: true, result: { refused: "Submit claim" } };
  const r = await call("POST", `/browsers/${data.id}/act`, { do: "click", ref: "e2" });
  answer = was;
  expect(r.status).toBe(403); expect(r.data.error).toContain("Submit claim");
  expect(codes.at(-1)!.indexOf("refused")).toBeLessThan(codes.at(-1)!.indexOf("l.click()"));
  expect((await call("POST", `/browsers/${data.id}/act`, { do: "click", ref: `e2"); evil("` })).status).toBe(400);
});

test("signing in: one browser per profile, closed to agents, saved when the profile is next opened", async () => {
  const a = await call("POST", "/browsers/logins", { url: "https://www.x.test/login" });
  expect(a.data).toMatchObject({ site: "x.test", profile: "x.test", url: `https://live.test/${a.data.id}` });
  expect((await call("POST", "/browsers/logins", { url: "x.test" })).data.id).toBe(a.data.id);
  expect(profiles).toEqual([{ name: "x.test" }]);
  expect(browsers.get(a.data.id).profile).toEqual({ name: "x.test", save_changes: true });
  for (const [path, b] of [["act", { do: "read" }], ["view", {}], ["screenshot", {}]] as const) expect((await call("POST", `/browsers/${a.data.id}/${path}`, b)).status).toBe(403);
  await call("POST", "/browsers", { url: "x.test", profile: "x.test" });
  expect(deleted).toContain(a.data.id);
});

test("agent-browser: connected to that browser and no other, through its environment", async () => {
  const { data } = await call("POST", "/browsers", { url: "x.test" });
  const bin = join(tmp, "bin"); mkdirSync(bin);
  writeFileSync(join(bin, "agent-browser"), `#!/bin/sh\necho "$AGENT_BROWSER_CDP|$AGENT_BROWSER_SESSION|$AGENT_BROWSER_PROVIDER|$*"\nexit 3\n`, { mode: 0o755 });
  const lw = async (...args: string[]) => {
    const p = Bun.spawn(["bun", join(ROOT, "scripts", "lw.ts"), "browser", ...args], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, AGENT_CONSOLE_URL: base, AGENT_CONSOLE_TOKEN: TOKEN, AGENT_BROWSER_PROVIDER: "kernel" } as any, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { out: out.trim(), err, code };
  };
  const [ok, other, session, upload] = await Promise.all([lw("ab", data.id, "snapshot", "-i", "--json"), lw("agent-browser", "someone-elses", "snapshot"), lw("ab", data.id, "--session", "x", "snapshot"), lw("ab", data.id, "upload", "@e1", "f.txt")]);
  expect(ok).toMatchObject({ out: `wss://cdp.test/${data.id}|lw-${data.id}||snapshot -i --json`, code: 3 });
  expect(other.code).not.toBe(0); expect(other.out).toBe(""); expect(other.err).toContain("wasn't opened by lofiwave");
  expect(session.code).not.toBe(0); expect(session.out).toBe("");
  expect(upload.code).not.toBe(0); expect(upload.err).toContain("lw browser upload");
  const strict = await call("POST", "/browsers", { url: "x.test", no_submit: true });
  expect((await call("POST", `/browsers/${strict.data.id}/cdp`)).status).toBe(403);
  const login = await call("POST", "/browsers/logins", { url: "y.test" });
  expect((await call("POST", `/browsers/${login.data.id}/cdp`)).status).toBe(403);
});

test("off again; the key stays in Keys", async () => {
  expect((await call("PUT", "/browsers/setup", { key: null })).data).toMatchObject({ on: false, keys: ["kernel"] });
});

test("which labels count as committing", async () => {
  const { COMMITS } = await import("../src/browsers");
  for (const l of ["Submit", "Pay $20", "Place order", "I agree", "Send message", "Cancel my booking"]) expect(COMMITS.test(l)).toBe(true);
  for (const l of ["Continue as guest", "Next", "Search", "Order history", "Cancel", "Sign in"]) expect(COMMITS.test(l)).toBe(false);
});
