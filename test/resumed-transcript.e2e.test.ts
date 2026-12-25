// A session resumed in another folder: claude's SessionStart hook reports a transcript under the new folder, but claude
// goes on writing to the original file. The chat must show that file, not "No messages yet".
import { test, expect, beforeAll, afterAll } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

const ROOT = resolve(import.meta.dir, "..");
const TOKEN = "test-token-resumed";
const SID = "11111111-2222-4333-8444-555555555555";

let tmp = "", base = "", real = "", reported = "", runId = 0;
let server: Bun.Subprocess | null = null;
let env: Record<string, string> = {};

const api = async (method: string, path: string, body?: any) => {
  const res = await fetch(`${base}/api${path}`, {
    method, headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data: any = await res.json();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${JSON.stringify(data)}`);
  return data;
};
async function start() {
  server = Bun.spawn(["bun", "run", join(ROOT, "src", "server.ts")], { cwd: ROOT, env, stdout: "ignore", stderr: "inherit" });
  for (let i = 0; i < 80; i++) {
    if (await api("GET", "/health").catch(() => null)) return;
    await Bun.sleep(250);
  }
  throw new Error("the server did not start");
}
async function stop() { server?.kill(); await server?.exited; server = null; }

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "lofiwave-resumed-"));
  for (const d of ["home", "data", "tmux", "work"]) mkdirSync(join(tmp, d));
  const projects = join(tmp, "home", ".claude", "projects");
  mkdirSync(join(projects, "-first-folder"), { recursive: true });
  real = join(projects, "-first-folder", `${SID}.jsonl`);
  reported = join(projects, "-second-folder", `${SID}.jsonl`);
  writeFileSync(real, JSON.stringify({
    type: "user", uuid: "u1", parentUuid: null, sessionId: SID, cwd: "/first/folder", timestamp: new Date().toISOString(),
    message: { role: "user", content: "hello from the first folder" },
  }) + "\n");
  const port = 20000 + Math.floor(Math.random() * 20000);
  base = `http://127.0.0.1:${port}`;
  env = { ...process.env as Record<string, string> };
  delete env.TMUX; delete env.TMUX_PANE;
  Object.assign(env, {
    HOME: join(tmp, "home"), DATA_DIR: join(tmp, "data"), TMUX_TMPDIR: join(tmp, "tmux"), PORT: String(port), HOST: "127.0.0.1",
    AUTH_TOKEN: TOKEN, OPEN_TERMINAL: "none", PASSWORD: "",
  });
  await start();
  await api("POST", "/process-types", { name: "nothing", kind: "agent", command: "/usr/bin/true", args: [], interactive_args: [] });
  runId = (await api("POST", "/processes", { type: "nothing", cwd: join(tmp, "work"), interactive: false })).id;
}, 30_000);

afterAll(async () => { await stop(); rmSync(tmp, { recursive: true, force: true }); });

const report = (session_id: string, transcript_path: string) =>
  api("POST", `/runs/${runId}/sessions`, { session_id, cwd: "/second/folder", transcript_path, source: "resume" });

test("a path the hook got wrong is replaced by the session's real transcript", async () => {
  expect((await report(SID, reported)).transcript_path).toBe(real);
  expect(JSON.stringify(await api("GET", `/runs/${runId}/chat`))).toContain("hello from the first folder");
});

test("a new session's path is kept though its file isn't written yet", async () => {
  const path = join(tmp, "home", ".claude", "projects", "-second-folder", "new-session.jsonl");
  expect((await report("new-session", path)).transcript_path).toBe(path);
});

test("sessions already recorded with a wrong path are repaired at startup", async () => {
  await stop();
  const db = new Database(join(tmp, "data", "agent-console.sqlite"));
  db.prepare("UPDATE sessions SET transcript_path = ? WHERE session_id = ?").run(reported, SID);
  db.close();
  await start();
  const s = (await api("GET", `/runs/${runId}/sessions`)).find((x: any) => x.session_id === SID);
  expect(s.transcript_path).toBe(real);
}, 30_000);
