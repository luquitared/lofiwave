/**
 * An agent's own tmux commands must not reach the server the sessions are in: a `tmux kill-server` meant for a scratch
 * server once ended every session on the machine. Runs a scratch console with its own TMUX_TMPDIR.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const TOKEN = "test-token";
const tmux = Bun.which("tmux");
let tmp = "", work = "", base = "", env: Record<string, string> = {}, server: Bun.Subprocess | undefined;

const api = async (method: string, path: string, body?: any) => {
  const res = await fetch(`${base}/api${path}`, { method, headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: body && JSON.stringify(body) });
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
  return res.json() as any;
};
async function until<T>(what: string, fn: () => Promise<T | null | undefined | false>, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(200);
  }
}
const boot = async () => {
  server = Bun.spawn(["bun", "run", join(ROOT, "src", "server.ts")], { cwd: ROOT, env, stdout: "ignore", stderr: "inherit" });
  await until("the server", () => api("GET", "/health"));
};
const start = (script: string) => api("POST", "/processes", { type: "shell", cwd: work, interactive: true, extra_args: [script] });
const screen = (id: number, text: string) => until(`"${text}" on run ${id}'s screen`, async () => (await api("GET", `/runs/${id}/screen`)).text.includes(text));

beforeAll(async () => {
  if (!tmux) return;
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "lofiwave-tmux-")));
  for (const d of ["home", "data", "tmux", "work"]) mkdirSync(join(tmp, d));
  work = join(tmp, "work");
  const port = 20000 + Math.floor(Math.random() * 20000);
  base = `http://127.0.0.1:${port}`;
  env = { ...process.env as Record<string, string> };
  delete env.TMUX; delete env.TMUX_PANE;
  Object.assign(env, {
    HOME: join(tmp, "home"), DATA_DIR: join(tmp, "data"), TMUX_TMPDIR: join(tmp, "tmux"), PORT: String(port), HOST: "127.0.0.1",
    AUTH_TOKEN: TOKEN, OPEN_TERMINAL: "none", PASSWORD: "",
  });
  await boot();
  await api("POST", "/process-types", { name: "shell", kind: "agent", command: "/bin/sh", args: ["-c"], interactive_args: ["-c"] });
}, 30_000);
afterAll(async () => {
  if (!tmux) return;
  server?.kill();
  await server?.exited;
  for (const socket of ["lofiwave", "default"]) Bun.spawnSync(["tmux", "-L", socket, "kill-server"], { env });
  rmSync(tmp, { recursive: true, force: true });
});

test.skipIf(!tmux)("an agent's tmux kill-server leaves the sessions alone", async () => {
  const bystander = await start("echo still here; exec sleep 600");
  await screen(bystander.id, "still here");
  // What happened: a "scratch" server by TMUX_TMPDIR alone, then kill-server. And a bare kill-server after it. The
  // guard keeps a broken test off the real default server.
  const agent = await start(`[ -n "$TMUX_TMPDIR" ] || exit 1; echo "tmux=[$TMUX$TMUX_PANE]" > env.txt
    mkdir scratch; TMUX_TMPDIR=$PWD/scratch tmux new-session -d -s mine; TMUX_TMPDIR=$PWD/scratch tmux kill-server
    tmux new-session -d -s other; tmux kill-server; echo cleaned up; exec sleep 600`);
  await screen(agent.id, "cleaned up");
  await Bun.sleep(1500);                                   // the pane watcher looks once a second
  for (const id of [bystander.id, agent.id]) expect((await api("GET", `/runs/${id}`)).status).toBe("running");
  expect(readFileSync(join(work, "env.txt"), "utf8").trim()).toBe("tmux=[]");
}, 40_000);

test.skipIf(!tmux)("a session from before, on the default server, is still followed, read and typed into", async () => {
  const old = await start("exec cat");
  await until("its pane", async () => (await api("GET", `/runs/${old.id}/screen`)).alive);
  server!.kill(); await server!.exited;
  // Move it to where the old version would have put it: the default server, no socket on the run.
  Bun.spawnSync(["tmux", "-L", "lofiwave", "kill-session", "-t", `=ac-${old.id}`], { env });
  const made = Bun.spawnSync(["tmux", "new-session", "-d", "-P", "-F", "#{pane_pid}", "-s", `ac-${old.id}`, "cat"], { env });
  const db = new Database(join(tmp, "data", "agent-console.sqlite"));
  db.prepare("UPDATE runs SET pid = ?, meta = json_remove(meta, '$.tmux_socket') WHERE id = ?").run(Number(made.stdout.toString()), old.id);
  db.close();
  await boot();
  // Long enough to go in as a paste, which passes through a tmux buffer on that same server.
  const text = `typed into the old one ${"x".repeat(100)} end`;
  await until("the text to go in", () => api("POST", `/runs/${old.id}/keys`, { text }));
  await screen(old.id, "typed into the old one");
  await api("POST", `/runs/${old.id}/kill?force=true`);
  await until("it to end", async () => (await api("GET", `/runs/${old.id}`)).status === "killed");
}, 60_000);
