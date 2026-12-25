// The transcript routes only read files that are really in the home directory: `..` and links in a recorded path are followed first.
import { test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const token = { authorization: "Bearer test-token-path", "content-type": "application/json" };
let tmp = "", base = "", run = 0, n = 0;
let server: Bun.Subprocess | null = null;
const post = async (path: string, body: any) => (await fetch(`${base}/api${path}`, { method: "POST", headers: token, body: JSON.stringify(body) })).json() as any;

beforeAll(async () => {
  tmp = mkdtempSync("/tmp/lwt-");
  for (const d of ["home/.claude", "disk/-work", "data", "work"]) mkdirSync(join(tmp, d), { recursive: true });
  symlinkSync(join(tmp, "disk"), join(tmp, "home/.claude/projects")); // conversations kept on another disk
  writeFileSync(join(tmp, "disk/-work/ok.jsonl"), "fine\n");
  writeFileSync(join(tmp, "home/in.jsonl"), "fine\n");
  writeFileSync(join(tmp, "secret"), "secret\n");
  symlinkSync(join(tmp, "secret"), join(tmp, "home/link.jsonl"));
  const port = 20000 + Math.floor(Math.random() * 20000);
  base = `http://127.0.0.1:${port}`;
  const env = { ...process.env as Record<string, string>, HOME: join(tmp, "home"), DATA_DIR: join(tmp, "data"), PORT: String(port), HOST: "127.0.0.1", AUTH_TOKEN: "test-token-path", OPEN_TERMINAL: "none", MIN_FREE_MEM_MB: "0" };
  server = Bun.spawn(["bun", "run", join(ROOT, "src", "server.ts")], { cwd: ROOT, env, stdout: "ignore", stderr: "inherit" });
  for (let i = 0; i < 80; i++) { if ((await fetch(`${base}/api/health`, { headers: token }).catch(() => null))?.ok) break; await Bun.sleep(250); }
  await post("/process-types", { name: "nap", kind: "app", command: "sleep", args: ["30"] });
  run = (await post("/processes", { type: "nap", cwd: join(tmp, "work") })).id;
}, 30_000);
afterAll(async () => { server?.kill(); await server?.exited; rmSync(tmp, { recursive: true, force: true }); });

const read = async (transcript_path: string) => {
  const session_id = `${String(++n).padStart(8, "0")}-1111-4111-8111-111111111111`;
  await post(`/runs/${run}/sessions`, { session_id, transcript_path });
  const res = await fetch(`${base}/api/runs/${run}/sessions/${session_id}/transcript`, { headers: token });
  return { status: res.status, text: await res.text() };
};

test("files in the home directory, and conversations linked from another disk, are served", async () => {
  expect(await read(join(tmp, "home/in.jsonl"))).toEqual({ status: 200, text: "fine\n" });
  expect(await read(join(tmp, "home/.claude/projects/-work/ok.jsonl"))).toEqual({ status: 200, text: "fine\n" });
});
test("a path that leaves the home directory with .. or a link is refused", async () => {
  for (const p of [`${tmp}/home/../secret`, `${tmp}/home/link.jsonl`, `${tmp}/secret`]) {
    const r = await read(p);
    expect(r.status).toBe(403);
    expect(r.text).not.toContain("secret\n");
  }
  expect((await read(join(tmp, "home/none.jsonl"))).status).toBe(404);
});
