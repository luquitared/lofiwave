// Working directories of processes: lsof output, and the real thing for a few children (one of them gone).
import { test, expect } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cwdsOf, parseLsofCwds } from "../src/procs";

test("lsof -Fpn: each process's folder, skipping one without any", () => {
  expect([...parseLsofCwds("p10\nfcwd\nn/a b\np11\np12\nfcwd\nn/c\n")]).toEqual([[10, "/a b"], [12, "/c"]]);
  expect(parseLsofCwds("").size).toBe(0);
});

test.skipIf(process.platform === "win32")("cwdsOf: several at once, a dead pid is null and doesn't lose the others", async () => {
  const dirs = [0, 1].map(() => realpathSync(mkdtempSync(join(tmpdir(), "lofiwave-cwd-"))));
  const kids = dirs.map((cwd) => Bun.spawn(["sleep", "30"], { cwd }));
  const dead = Bun.spawn(["true"]);
  await dead.exited;
  try {
    const got = await cwdsOf([...kids, dead].map((k) => ({ pid: k.pid, elapsedSec: 0 })));
    expect(kids.map((k) => got.get(k.pid))).toEqual(dirs);
    expect(got.get(dead.pid)).toBeNull();
  } finally { for (const k of kids) k.kill(); }
});
