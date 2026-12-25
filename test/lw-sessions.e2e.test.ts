// `lw ls/start/send/wait/log/stop/open` against a scratch lofiwave (own data dir, HOME, port and tmux server) running
// test/fake-claude/claude, which answers a message and then never goes idle.
import { test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, mkdirSync, chmodSync, rmSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { durMs, sessionLine, stateOf } from "../scripts/lw-sessions";

const ROOT = resolve(import.meta.dir, "..");
const FAKE = join(ROOT, "test", "fake-claude", "claude");
const TOKEN = "test-token-lw";
const tmux = Bun.which("tmux");
let tmp = "", base = "", work = "";
let server: Bun.Subprocess | null = null;
let env: Record<string, string> = {};

const post = (path: string, body: any) => fetch(`${base}/api${path}`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(body) });
async function lw(args: string[], { stdin = "", run = "" } = {}) {
  const p = Bun.spawn(["bun", join(ROOT, "scripts", "lw.ts"), ...args], {
    cwd: work, stdin: new Blob([stdin]), stdout: "pipe", stderr: "pipe",
    env: { ...env, AGENT_CONSOLE_URL: base, AGENT_CONSOLE_TOKEN: TOKEN, AGENT_CONSOLE_RUN_ID: run },
  });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out: out.trim(), err: err.trim(), code };
}

beforeAll(async () => {
  if (!tmux) return;
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "lofiwave-lw-")));
  for (const d of ["home", "data", "tmux", "work"]) mkdirSync(join(tmp, d));
  work = join(tmp, "work");
  chmodSync(FAKE, 0o755);
  const port = 20000 + Math.floor(Math.random() * 20000);
  base = `http://127.0.0.1:${port}`;
  env = { ...process.env as Record<string, string> };
  delete env.TMUX; delete env.TMUX_PANE;
  Object.assign(env, {
    HOME: join(tmp, "home"), DATA_DIR: join(tmp, "data"), TMUX_TMPDIR: join(tmp, "tmux"), PORT: String(port), HOST: "127.0.0.1",
    AUTH_TOKEN: TOKEN, OPEN_TERMINAL: "none", PASSWORD: "", FAKE_FIRST_TURN_MS: "4000",
  });
  server = Bun.spawn(["bun", "run", join(ROOT, "src", "server.ts")], { cwd: ROOT, env, stdout: "ignore", stderr: "inherit" });
  for (let i = 0; ; i++) {
    if (await fetch(`${base}/api/health`).then(() => true, () => false)) break;
    if (i > 80) throw new Error("the server didn't start");
    await Bun.sleep(250);
  }
  const res = await post("/process-types", { name: "fakeclaude", kind: "agent", command: FAKE, args: [], interactive_args: [] });
  expect(res.ok).toBe(true);
  const sh = await post("/process-types", { name: "echoer", kind: "agent", command: "/bin/sh", args: ["-c", "sleep 1; echo it said hello"], interactive_args: [] });
  expect(sh.ok).toBe(true);
}, 30_000);

afterAll(async () => {
  if (!tmux) return;
  server?.kill();
  await server?.exited;
  Bun.spawnSync(["tmux", "-L", "lofiwave", "kill-server"], { env });
  rmSync(tmp, { recursive: true, force: true });
});

test("durations and state lines", () => {
  expect([durMs("90"), durMs("90s"), durMs("20m"), durMs("2h"), durMs("soon")]).toEqual([90_000, 90_000, 1_200_000, 7_200_000, null]);
  expect(stateOf({ status: "queued", activity: "done" })).toBe("queued");
  expect(stateOf({ status: "running", activity: "waiting_input", waiting_for: "trust" })).toBe("needs an answer (trust)");
  expect(sessionLine({ id: 7, status: "running", activity: "idle", activity_since: Date.now(), type_name: "claude", cwd: "/srv/app", prompt: "fix it\nplease" }, 7))
    .toMatch(/^\s+7  idle 0s\s+claude\s+\/srv\/app  fix it  \(this session\)$/);
});

test.skipIf(!tmux)("start, list, message, read and stop a session", async () => {
  const run = JSON.parse((await lw(["start", "--type", "fakeclaude", "--json"])).out);
  const id = String(run.id);
  expect(run.cwd).toBe(work); // the folder lw was run in
  expect((await lw(["ls"])).out).toContain(`${id}  `);

  const reply = await lw(["send", id, "--wait", "--for", "40s", "six times seven"]);
  expect(reply).toEqual({ out: "ANSWER: six times seven", err: "", code: 0 });
  expect((await lw(["log", id, "--last", "200"])).out).toContain("> six times seven");
  expect((await lw(["log", id, "--screen"])).out).toContain("fake claude");

  // It never goes idle, so waiting runs out of time, with its own exit code.
  const w = await lw(["wait", id, "--for", "2s"]);
  expect(w.code).toBe(2);
  expect(w.err).toContain("still working");
  expect((await lw(["wait", id], { run: id })).err).toContain("this session");

  expect((await lw(["open", id, "--print"])).out).toBe(`${base}/#sessions/${id}`);
  expect((await lw(["stop", id])).out).toBe(`run ${id} stopped`);
  expect((await lw(["ls"])).out).toBe("no live sessions");
  expect((await lw(["ls", "--all"])).out).toContain("killed");
}, 90_000);

test.skipIf(!tmux)("a headless run: prompt on stdin, its controller recorded, its output when it ends", async () => {
  const parent = JSON.parse((await lw(["start", "x", "--type", "echoer", "--headless", "--json"])).out);
  const run = JSON.parse((await lw(["start", "-", "--type", "echoer", "--headless", "--json"], { stdin: "from stdin\n", run: String(parent.id) })).out);
  expect(run.prompt).toBe("from stdin");
  expect(run.parent_run).toBe(parent.id);
  const w = await lw(["wait", String(run.id), "--done", "--for", "20s"]);
  expect(w.code).toBe(0);
  expect(w.out).toContain("it said hello");
}, 30_000);

test.skipIf(!tmux)("mistakes are refused, not guessed at", async () => {
  expect((await lw(["start", "x", "--cwdd", "/tmp"])).err).toContain("unknown option --cwdd");
  expect((await lw(["send", "nope", "hi"])).err).toContain("which run?");
  expect((await lw(["log", "9999"])).code).toBe(1);
  expect((await lw(["wait", "1", "--for", "soon"])).err).toContain("--for wants a duration");
}, 20_000);
