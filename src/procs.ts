/**
 * Cross-platform OS process discovery and termination.
 * Linux is the primary target; macOS and Windows are best-effort.
 */
import { readlinkSync } from "node:fs";

export type OsProcess = {
  pid: number;
  ppid: number;
  user: string;
  cmd: string;
  elapsedSec: number | null;
  rssKb: number | null;
  cpu: number | null;
  cwd: string | null;
};

const isWin = process.platform === "win32";
const isMac = process.platform === "darwin";

/** Parse ps etime: [[dd-]hh:]mm:ss */
function parseEtime(s: string): number | null {
  const m = s.match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/);
  if (!m) return null;
  const [, d, h, mi, se] = m;
  return (Number(d ?? 0) * 86400) + (Number(h ?? 0) * 3600) + Number(mi) * 60 + Number(se);
}

async function run(cmd: string[]): Promise<string> {
  const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "ignore" });
  const out = await new Response(p.stdout).text();
  await p.exited;
  return out;
}

async function listUnix(): Promise<OsProcess[]> {
  const out = await run(["ps", "-eo", "pid=,ppid=,etime=,rss=,pcpu=,user=,args="]);
  const procs: OsProcess[] = [];
  for (const line of out.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    const m = t.match(/^(\d+)\s+(\d+)\s+(\S+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/);
    if (!m) continue;
    procs.push({
      pid: Number(m[1]), ppid: Number(m[2]), elapsedSec: parseEtime(m[3]), rssKb: Number(m[4]),
      cpu: Number(m[5]), user: m[6], cmd: m[7], cwd: null,
    });
  }
  return procs;
}

async function listWindows(): Promise<OsProcess[]> {
  const script =
    "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine,Name,WorkingSetSize,CreationDate | ConvertTo-Json -Compress";
  const out = await run(["powershell", "-NoProfile", "-Command", script]);
  let arr: any[] = [];
  try { arr = JSON.parse(out); if (!Array.isArray(arr)) arr = [arr]; } catch { return []; }
  const nowMs = Date.now();
  return arr.map((p) => {
    let elapsed: number | null = null;
    const cd = p.CreationDate;
    if (typeof cd === "string") {
      const m = cd.match(/\/Date\((\d+)\)\//);
      if (m) elapsed = Math.round((nowMs - Number(m[1])) / 1000);
    }
    return {
      pid: Number(p.ProcessId), ppid: Number(p.ParentProcessId), user: "",
      cmd: p.CommandLine || p.Name || "", elapsedSec: elapsed,
      rssKb: p.WorkingSetSize ? Math.round(p.WorkingSetSize / 1024) : null, cpu: null, cwd: null,
    };
  });
}

export async function listOsProcesses(): Promise<OsProcess[]> {
  return isWin ? listWindows() : listUnix();
}

/** The folders in `lsof -Fpn` output: a `p<pid>` line, then that process's `n<path>`. */
export function parseLsofCwds(out: string): Map<number, string> {
  const cwds = new Map<number, string>();
  let pid = 0;
  for (const line of out.split("\n")) {
    if (line[0] === "p") pid = Number(line.slice(1));
    else if (line[0] === "n" && pid) cwds.set(pid, line.slice(1));
  }
  return cwds;
}

/** How long a process's folder is remembered: the console polls every few seconds, and agents rarely move. */
const CWD_TTL_MS = 30_000;
const cwdCache = new Map<number, { cwd: string | null; at: number }>();

/**
 * Best-effort working directories. On a Mac, one `lsof` answers for all of them: spawning blocks the server's event
 * loop, and one per process (every MCP server under every session) froze it for about a second on each poll.
 */
export async function cwdsOf(procs: Pick<OsProcess, "pid" | "elapsedSec">[]): Promise<Map<number, string | null>> {
  const t = Date.now(), out = new Map<number, string | null>(), ask: number[] = [];
  for (const [pid, c] of cwdCache) if (t - c.at >= CWD_TTL_MS) cwdCache.delete(pid);
  for (const p of procs) {
    const c = cwdCache.get(p.pid);
    // Started after it was cached (ps gives whole seconds): another process that got the same pid.
    if (c && p.elapsedSec !== null && (p.elapsedSec + 1) * 1000 >= t - c.at) out.set(p.pid, c.cwd);
    else ask.push(p.pid);
  }
  if (!ask.length) return out;
  let found = new Map<number, string>();
  try {
    if (process.platform === "linux") {
      for (const pid of ask) { try { found.set(pid, readlinkSync(`/proc/${pid}/cwd`)); } catch { /* permission denied or gone */ } }
    } else if (isMac) {
      // It exits 1 when any of the pids is gone, and still prints the rest.
      found = parseLsofCwds(await run(["lsof", "-a", "-p", ask.join(","), "-d", "cwd", "-Fpn"]));
    }
  } catch { /* no lsof */ }
  for (const pid of ask) {
    const cwd = found.get(pid) ?? null;
    out.set(pid, cwd);
    cwdCache.set(pid, { cwd, at: t });
  }
  return out;
}

export function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e: any) { return e?.code === "EPERM"; }
}

export async function killPid(pid: number, force = false): Promise<void> {
  if (isWin) {
    const p = Bun.spawn(["taskkill", "/PID", String(pid), "/T", ...(force ? ["/F"] : [])], { stdout: "ignore", stderr: "ignore" });
    await p.exited;
    return;
  }
  process.kill(pid, force ? "SIGKILL" : "SIGTERM");
}

/** Kill a process and all of its descendants (children first). */
export async function killTree(pid: number, force = false): Promise<void> {
  if (isWin) return killPid(pid, force);
  const procs = await listOsProcesses();
  const children = new Map<number, number[]>();
  for (const p of procs) (children.get(p.ppid) ?? children.set(p.ppid, []).get(p.ppid)!).push(p.pid);
  const order: number[] = [];
  const walk = (id: number) => { for (const c of children.get(id) ?? []) walk(c); order.push(id); };
  walk(pid);
  let firstErr: unknown = null;
  for (const id of order) {
    try { await killPid(id, force); } catch (e) { if (id === pid) firstErr = e; }
  }
  if (firstErr) throw firstErr;
}
