// lofiwave installs ccx when the machine has none (src/ccx.ts ensureCcx): against a local stand-in repo, never GitHub.
// Each case runs in its own bun process, because config reads DATA_DIR and HOME when it's first imported.
import { test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

const ROOT = resolve(import.meta.dir, "..");
const git = Bun.which("git");
let tmp = "", repo = "";

const sh = (cmd: string[], cwd: string) => {
  const r = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`${cmd.join(" ")}: ${r.stderr}`);
  return r.stdout.toString().trim();
};
const commit = (msg: string) => { sh(["git", "add", "-A"], repo); sh(["git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", msg], repo); };

/** Run ensureCcx in a fresh process with no ccx anywhere (empty HOME, PATH without ~/.bun/bin) unless `env` adds one. */
function ensure(data: string, env: Record<string, string> = {}) {
  const home = join(tmp, "home");
  mkdirSync(home, { recursive: true });
  const path = (process.env.PATH ?? "").split(":").filter((p) => !p.includes(".bun/bin") && !existsSync(join(p, "ccx"))).join(":");
  const code = `const { ensureCcx, ccxStatus } = await import(${JSON.stringify(join(ROOT, "src", "ccx.ts"))});
    const r = await ensureCcx(${JSON.stringify(join(data, "bin"))});
    console.log(JSON.stringify({ r, status: ccxStatus() }));`;
  const p = Bun.spawnSync([process.execPath, "-e", code], {
    cwd: ROOT, stdout: "pipe", stderr: "pipe",
    env: { PATH: path, HOME: home, DATA_DIR: data, AUTH_TOKEN: "t", CCX_REPO: repo, ...env },
  });
  const out = p.stdout.toString().trim().split("\n").pop()!;
  try { return JSON.parse(out) as { r: string; status: { available: boolean; path: string | null } }; }
  catch { throw new Error(`no result: ${out}\n${p.stderr}`); }
}

beforeAll(() => {
  if (!git) return;
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "lofiwave-ccx-install-"))); // /var is /private/var on macOS
  repo = join(tmp, "ccx-src");
  mkdirSync(join(repo, "src"), { recursive: true });
  sh(["git", "init", "-q", "-b", "main"], repo);
  writeFileSync(join(repo, "src", "cli.ts"), `console.log("fake ccx v1", process.argv.slice(2).join(" "));\n`);
  commit("v1");
});
afterAll(() => { if (tmp) rmSync(tmp, { recursive: true, force: true }); });

test.skipIf(!git)("installs ccx into DATA_DIR when the machine has none, with a ccx command next to lw", () => {
  const data = join(tmp, "data1");
  const first = ensure(data);
  expect(first.r).toBe("installed");
  expect(first.status.available).toBe(true);
  expect(first.status.path).toBe(join(data, "ccx", "src", "cli.ts"));
  // The command in DATA_DIR/bin runs it with lofiwave's bun.
  const out = sh([join(data, "bin", "ccx"), "search", "hello"], tmp);
  expect(out).toBe("fake ccx v1 search hello");

  // The next start brings it up to date (fast-forward).
  writeFileSync(join(repo, "src", "cli.ts"), `console.log("fake ccx v2");\n`);
  commit("v2");
  expect(ensure(data).r).toBe("updated");
  expect(sh([join(data, "bin", "ccx")], tmp)).toBe("fake ccx v2");
});

test.skipIf(!git)("a ccx you installed yourself wins and is left alone; LOFIWAVE_CCX=off installs nothing", () => {
  const mine = join(tmp, "mine", "ccx");
  mkdirSync(join(tmp, "mine"), { recursive: true });
  writeFileSync(mine, "#!/bin/sh\necho mine\n", { mode: 0o755 });
  const data = join(tmp, "data2");
  const r = ensure(data, { CCX_BIN: mine });
  expect(r.r).toBe("yours");
  expect(r.status.path).toBe(realpathSync(mine));
  expect(existsSync(join(data, "ccx"))).toBe(false);
  expect(existsSync(join(data, "bin", "ccx"))).toBe(false);

  const off = join(tmp, "data3");
  const o = ensure(off, { LOFIWAVE_CCX: "off" });
  expect(o.r).toBe("off");
  expect(o.status.available).toBe(false);
  expect(existsSync(join(off, "ccx"))).toBe(false);
});

test.skipIf(!git)("a repo that can't be cloned fails quietly, and search says how to install it", () => {
  const data = join(tmp, "data4");
  const r = ensure(data, { CCX_REPO: join(tmp, "no-such-repo") });
  expect(r.r).toBe("failed");
  expect(r.status.available).toBe(false);
  expect(readFileSync(join(ROOT, "src", "ccx.ts"), "utf8")).toContain("LOFIWAVE_CCX=off");
});
