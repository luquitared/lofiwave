// End to end: an idle session is put to sleep, keeps its place in the console, and the next message wakes it with the
// options it had. Same scratch setup as messages.e2e.test.ts (own data dir, HOME, port and tmux server).
import { test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

const ROOT = resolve(import.meta.dir, "..");
const FAKE = join(ROOT, "test", "fake-claude-idle", "claude");
const TOKEN = "test-token-sleep";
const tmux = Bun.which("tmux");
let tmp = "", base = "", work = "";
let server: Bun.Subprocess | null = null;
let env: Record<string, string> = {};

const raw = async (method: string, path: string, body?: any) => {
  const res = await fetch(`${base}/api${path}`, { method, headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, data: await res.json() as any };
};
const api = async (method: string, path: string, body?: any) => {
  const { status, data } = await raw(method, path, body);
  if (status >= 400) throw new Error(`${method} ${path}: ${status} ${JSON.stringify(data)}`);
  return data;
};
async function until<T>(what: string, fn: () => Promise<T | null | undefined | false>, ms = 25_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(200);
  }
}
const start = (prompt: string, o: any = {}) => api("POST", "/processes", { type: "sleeper", cwd: work, prompt, interactive: true, ...o });
const run = (id: number) => api("GET", `/runs/${id}`);
const ended = (id: number) => until(`run ${id} to end`, async () => { const r = await run(id); return r.status !== "running" && r; });
const answered = (id: number, text: string) => until(`"${text}" answered`, async () => {
  const r = await run(id);
  return r.activity === "idle" && (await api("GET", `/runs/${id}/sessions/${r.session_id}/messages`)).some((m: any) => m.text === `ANSWER: ${text}`) && r;
});
const argvs = () => readFileSync(join(tmp, "home", "argv.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));

beforeAll(async () => {
  if (!tmux) return;
  tmp = mkdtempSync(join(tmpdir(), "lofiwave-sleep-"));
  for (const d of ["home", "data", "tmux", "work"]) mkdirSync(join(tmp, d));
  work = join(tmp, "work");
  const port = 20000 + Math.floor(Math.random() * 20000);
  base = `http://127.0.0.1:${port}`;
  env = { ...process.env as Record<string, string> };
  for (const k of ["TMUX", "TMUX_PANE", "CLAUDE_CONFIG_DIR"]) delete env[k];
  Object.assign(env, {
    HOME: join(tmp, "home"), DATA_DIR: join(tmp, "data"), TMUX_TMPDIR: join(tmp, "tmux"), PORT: String(port), HOST: "127.0.0.1",
    AUTH_TOKEN: TOKEN, OPEN_TERMINAL: "none", PASSWORD: "", AGENT_IDLE_STOP_SEC: "600", MAX_AGENT_RUNS: "3", MIN_FREE_MEM_MB: "0", MAKE_ROOM_IDLE_SEC: "1",
  });
  server = Bun.spawn(["bun", "run", join(ROOT, "src", "server.ts")], { cwd: ROOT, env, stdout: "ignore", stderr: "inherit" });
  await until("the server", () => api("GET", "/health"));
  await api("POST", "/process-types", { name: "sleeper", kind: "agent", command: FAKE, args: ["{prompt}"], interactive_args: ["{prompt}"], resume_args: ["--resume", "{session}"] });
}, 30_000);
afterAll(async () => {
  if (!tmux) return;
  server?.kill();
  await server?.exited;
  Bun.spawnSync(["tmux", "-L", "lofiwave", "kill-server"], { env });
  rmSync(tmp, { recursive: true, force: true });
});

test.skipIf(!tmux)("an idle session sleeps; a message wakes it once, with its options, and is answered", async () => {
  const a = await start("one", { idle_stop_sec: 3, extra_args: ["--model", "opus", "--add-dir", "/tmp"] });
  const sid = (await answered(a.id, "one")).session_id;
  const old = await ended(a.id);
  expect(old).toMatchObject({ status: "success" });
  expect(old.meta.asleep).toBeGreaterThan(0);
  const c = await api("GET", "/console");
  expect([c.live, c.asleep, c.ended].map((l) => l.map((r: any) => r.id))).toEqual([[], [a.id], []]);

  // Two at once: one process, both messages.
  const sent = await Promise.all(["two", "three"].map((text) => api("POST", `/runs/${a.id}/message`, { text })));
  const id = sent[0].run.id;
  expect(sent[1].run.id).toBe(id);
  expect(id).not.toBe(a.id);
  expect((await run(id)).session_id).toBe(sid);
  const resumed = argvs().filter((x) => x.argv.includes("--resume"));
  expect(resumed).toHaveLength(1);
  expect(resumed[0].argv.join(" ")).toContain("--model opus --add-dir /tmp");
  await until("both messages read", async () => {
    const all = (await api("GET", `/runs/${id}/sessions/${sid}/messages`)).filter((m: any) => m.role === "user").map((m: any) => m.text).join(" ");
    return all.includes("two") && all.includes("three");
  });
  expect((await run(a.id)).meta).toMatchObject({ woken_as: id });

  // It sleeps again with the setting it had; ending it moves it out of the list, and a message no longer wakes it.
  await ended(id);
  await api("POST", `/runs/${id}/kill`);
  expect((await api("GET", "/console")).asleep).toEqual([]);
  expect((await raw("POST", `/runs/${id}/message`, { text: "four" })).status).toBe(409);
}, 90_000);

test.skipIf(!tmux)("pinned sessions, ones with a wakeup due, and swarm workers don't go to sleep", async () => {
  const [pinned, waking, worker] = await Promise.all([start("p", { idle_stop_sec: 3 }), start("wake me", { idle_stop_sec: 3 }), start("w", { idle_stop_sec: 3, group: "swarm" })]);
  await api("POST", `/runs/${pinned.id}/pin`, { pinned: true });
  const w = await ended(worker.id);
  expect(w.status).toBe("success");
  expect(w.meta.asleep).toBeUndefined();
  await Bun.sleep(4000);
  expect((await run(pinned.id)).status).toBe("running");
  expect((await run(waking.id)).status).toBe("running");
  expect((await raw("POST", `/runs/${waking.id}/sleep`)).status).toBe(409);
  for (const r of [pinned, waking]) await api("POST", `/runs/${r.id}/kill`);
}, 60_000);

test.skipIf(!tmux)("a full machine puts the longest-idle session to sleep instead of refusing a new one", async () => {
  const ids: number[] = [];
  for (const p of ["a", "b", "c"]) { const r = await start(p); ids.push(r.id); await answered(r.id, p); }
  await Bun.sleep(4000);
  const d = await start("d");
  expect((await run(ids[0])).meta.asleep).toBeGreaterThan(0);
  expect((await run(ids[1])).status).toBe("running");
  for (const id of [...ids.slice(1), d.id]) await api("POST", `/runs/${id}/kill`);
  await api("POST", `/runs/${ids[0]}/kill`);
}, 60_000);

test.skipIf(!tmux)("a question on waking is left for a person: the message isn't typed into it", async () => {
  const r = await start("q", { env: { FAKE_RESUME_ASKS: "1" } });
  await answered(r.id, "q");
  await until("sleep", async () => (await raw("POST", `/runs/${r.id}/sleep`)).status === 200);
  const { status, data } = await raw("POST", `/runs/${r.id}/message`, { text: "hello" });
  expect(status).toBe(409);
  expect(data.run_id).toBeGreaterThan(r.id);
  expect((await api("GET", `/runs/${data.run_id}/screen`)).text).toContain("Resume this conversation?");
  await api("POST", `/runs/${data.run_id}/kill`);
}, 60_000);
