/**
 * `lw ls | start | send | wait | log | stop | open`: this console's sessions from the command line, for people in a
 * terminal and for agents that hand work to other agents. Only a client of the HTTP API (README, "Runs").
 */
import { homedir } from "node:os";
import { resolve } from "node:path";
import { URL_, call, die, parse } from "./lw-keys";

export const SESSIONS_HELP = `Sessions (agents lofiwave runs; <run> is the number lw ls shows)
  lw ls [--all] [--json]           live sessions and whether each is working, idle or needs an answer
                                   (--all: also the latest ended ones)
  lw start ["<prompt>" | -] [--cwd <dir>] [--type claude] [--config <name>] [--args "<agent flags>"] [--headless] [--json]
                                   start one, here unless --cwd says otherwise (-: the prompt is on stdin)
  lw send <run> "<text>" | - [--wait] [--for <dur>] [--json]
                                   message it; if it is busy it reads it later. --wait prints its reply
  lw wait <run> [--done] [--for <dur>] [--json]
                                   until its turn is over (--done: until it ends), then print the last thing it said
  lw log <run> [--last <n>] [--screen] [--json]
                                   the conversation's last n entries (default 20), or what its terminal shows
  lw stop <run> [--force]          end it
  lw open <run> [--print]          open it in the browser (--print: only the address)
    --for: 90s, 20m, 2h (default 1h). send --wait and wait exit 2 when time runs out, 3 when it needs an answer
    A prompt or message that starts with "--" goes last, after a bare --
`;

const RUN = Number(process.env.AGENT_CONSOLE_RUN_ID) || 0;
const POLL_SEC = 20;
const TIMED_OUT = 2, NEEDS_ANSWER = 3;

/** 90, 90s, 20m, 2h → milliseconds. */
export function durMs(s: string): number | null {
  const m = /^(\d+(?:\.\d+)?)([smh]?)$/.exec(s.trim());
  return m ? Math.round(Number(m[1]) * { "": 1000, s: 1000, m: 60_000, h: 3600_000 }[m[2] as "s"]) : null;
}
const since = (ms: number) => { const s = Math.max(0, Math.round((Date.now() - ms) / 1000)); return s < 90 ? `${s}s` : s < 5400 ? `${Math.round(s / 60)}m` : s < 172_800 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86_400)}d`; };
const tilde = (p: string) => { const h = homedir(); return p === h || p.startsWith(`${h}/`) ? `~${p.slice(h.length)}` : p; };
const print = (v: unknown) => console.log(JSON.stringify(v, null, 2));

/** Like parse, but a flag the command doesn't have is an error: a typo would otherwise swallow the next word. */
function args(argv: string[], bools: string[], values: string[] = []) {
  const p = parse(argv, bools);
  for (const f of Object.keys(p.flags)) if (![...bools, ...values].includes(f)) die(`unknown option --${f} (lw help)`);
  return { flags: p.flags, pos: [...p.pos, ...(p.after ?? [])] };
}
function runId(v: string | undefined, usage: string): number {
  if (!v || !/^\d+$/.test(v) || !Number(v)) die(`which run? ${usage} (lw ls)`);
  return Number(v);
}
const textOf = async (words: string[]) => (words.length === 1 && words[0] === "-" ? await Bun.stdin.text() : words.join(" ")).trim();
function deadlineOf(flags: Record<string, string>): number {
  const ms = durMs(flags.for ?? "1h");
  if (!ms) die(`--for wants a duration like 90s, 20m or 2h, not "${flags.for}"`);
  return Date.now() + ms;
}
const pollSec = (deadline: number) => Math.max(1, Math.min(POLL_SEC, Math.ceil((deadline - Date.now()) / 1000)));

/** What a run is doing, in a few words. A queued run's `activity` is "done", so its status goes first. */
export function stateOf(r: any): string {
  if (r.status !== "running") return r.status;
  return r.activity === "waiting_input" ? `needs an answer${r.waiting_for ? ` (${r.waiting_for})` : ""}` : r.activity;
}
export function sessionLine(r: any, mine = RUN): string {
  const at = r.status === "queued" ? r.started_at : r.activity_since ?? r.started_at;
  const what = r.workflow_name || (r.prompt ?? "").trim().split("\n")[0].slice(0, 80);
  return `${String(r.id).padStart(5)}  ${`${stateOf(r)} ${since(at)}`.padEnd(16)}  ${r.type_name.padEnd(8)}  ${tilde(r.cwd)}${what ? `  ${what}` : ""}${r.id === mine ? "  (this session)" : ""}`;
}

const messagesOf = async (r: any, limit: number): Promise<{ role: string; text: string; at: string | null }[]> =>
  r.session_id ? call("GET", `/runs/${r.id}/sessions/${encodeURIComponent(r.session_id)}/messages?limit=${limit}`) : [];

function needsAnswer(r: any): never {
  die(`run ${r.id} ${stateOf(r)}: see it with lw log ${r.id} --screen, answer it with lw open ${r.id}`, NEEDS_ANSWER);
}
const notSelf = (id: number) => { if (id === RUN) die(`run ${id} is this session: it can't wait for itself`); };

async function ls(argv: string[]) {
  const { flags } = args(argv, ["all", "json"]);
  const get = async (q: string) => (await call("GET", `/runs?${q}`)).runs as any[];
  const [queued, running, recent] = await Promise.all([get("status=queued&limit=500"), get("status=running&limit=500"), flags.all ? get("limit=50") : []]);
  const seen = new Map([...recent, ...queued, ...running].map((r) => [r.id, r]));
  const runs = [...seen.values()].sort((a, b) => b.id - a.id);
  if (flags.json) return print(runs);
  console.log(runs.length ? runs.map((r) => sessionLine(r)).join("\n") : `no ${flags.all ? "" : "live "}sessions`);
}

async function start(argv: string[]) {
  const { pos, flags } = args(argv, ["headless", "json"], ["cwd", "type", "config", "args"]);
  const cwd = resolve(flags.cwd ?? ".");
  const prompt = await textOf(pos);
  if (flags.headless && !prompt) die("a headless session needs a prompt");
  const r = await call("POST", "/processes", {
    type: flags.type ?? "claude", cwd, prompt, config: flags.config, extra_args: flags.args,
    ...(flags.headless ? { interactive: false } : {}),
  });
  if (flags.json) return print(r);
  console.log(`run ${r.id} ${r.status === "queued" ? "is queued" : "started"} in ${tilde(r.cwd)}`);
}

async function send(argv: string[]) {
  const { pos, flags } = args(argv, ["wait", "json"], ["for"]);
  const id = runId(pos[0], 'lw send <run> "<text>"');
  const text = await textOf(pos.slice(1));
  if (!text) die(`what is the message? lw send ${id} "<text>"`);
  if (flags.wait) notSelf(id);
  const deadline = deadlineOf(flags);
  const sent = await call("POST", `/runs/${id}/message`, { text });
  if (sent.delivered === false) die(`not delivered: run ${id}'s input box didn't take it (lw log ${id} --screen)`);
  if (!flags.wait) {
    if (flags.json) return print(sent);
    return console.log(sent.queued ? `queued: run ${id} is busy and reads it when it can` : sent.delivered === null ? "sent (this agent can't confirm it arrived)" : "delivered");
  }
  for (;;) {
    const m = await call("GET", `/runs/${id}/messages/${sent.message_id}?wait=${pollSec(deadline)}`);
    if (m.state === "answered") return flags.json ? print(m) : console.log(m.reply?.text || "(it finished without saying anything)");
    if (m.state === "removed") die(`run ${id} dropped the message unread${m.removed_reason ? ` (${m.removed_reason})` : ""}`);
    if (!m.tracked) die(`sent, but its reply can't be followed: ${m.note}. Try lw wait ${id}, then lw log ${id}`);
    const r = await call("GET", `/runs/${id}`);
    if (r.status !== "running") die(`run ${id} ended (${r.status}) before it answered`);
    if (r.activity === "waiting_input") needsAnswer(r);
    if (Date.now() >= deadline) die(`no reply yet (the message is ${m.state}); it was sent, so don't send it again`, TIMED_OUT);
  }
}

async function wait(argv: string[]) {
  const { pos, flags } = args(argv, ["done", "json"], ["for"]);
  const id = runId(pos[0], "lw wait <run>");
  notSelf(id);
  const deadline = deadlineOf(flags);
  for (;;) {
    const r = await call("GET", `/runs/${id}/wait?until=${flags.done ? "done" : "idle"}&timeout=${pollSec(deadline)}`);
    // A queued run counts as reached for the API: it isn't running. Here it hasn't started.
    if (r.status === "queued") await Bun.sleep(1000);
    else if (r.activity === "waiting_input") needsAnswer(r);
    else if (r.reached) {
      if (flags.json) return print(r);
      console.error(`run ${id}: ${stateOf(r)}`);
      const last = (await messagesOf(r, 200)).findLast((m) => m.role === "assistant");
      if (last) return console.log(last.text);
      if (r.status !== "running") console.log(String((await call("GET", `/runs/${id}`)).output ?? "").trimEnd());
      return;
    }
    if (Date.now() >= deadline) die(`run ${id} is still ${stateOf(r)}`, TIMED_OUT);
  }
}

async function log(argv: string[]) {
  const { pos, flags } = args(argv, ["screen", "json"], ["last"]);
  const id = runId(pos[0], "lw log <run>");
  const n = Number(flags.last ?? 20);
  if (!Number.isInteger(n) || n < 1) die("--last wants a number");
  if (flags.screen) {
    const s = await call("GET", `/runs/${id}/screen?lines=100`);
    if (s.error) die(s.error);
    return flags.json ? print(s) : console.log(s.text.trimEnd());
  }
  const r = await call("GET", `/runs/${id}`);
  const messages = await messagesOf(r, n);
  if (flags.json) return print(messages.length ? messages : { output: r.output });
  if (messages.length) return console.log(messages.map((m) => (m.role === "tool" ? `  · ${m.text}` : `${m.role === "user" ? "> " : ""}${m.text}`)).join("\n\n"));
  console.log(String(r.output ?? "").trimEnd() || `nothing yet (lw log ${id} --screen shows its terminal)`);
}

async function stop(argv: string[]) {
  const { pos, flags } = args(argv, ["force"]);
  const id = runId(pos[0], "lw stop <run>");
  const r = await call("POST", `/runs/${id}/kill${flags.force ? "?force=1" : ""}`);
  if (r.status === "running") die(`run ${id} is still running (lw stop ${id} --force)`);
  console.log(`run ${id} stopped`);
}

async function open(argv: string[]) {
  const { pos, flags } = args(argv, ["print"]);
  const id = runId(pos[0], "lw open <run>");
  await call("GET", `/runs/${id}`); // says so when there is no such run
  const url = `${URL_}/#sessions/${id}`;
  console.log(url);
  if (flags.print) return;
  const bin = process.platform === "darwin" ? "open" : Bun.which("xdg-open");
  if (bin) Bun.spawnSync([bin, url], { stdout: "ignore", stderr: "ignore" });
}

export const SESSION_COMMANDS: Record<string, (argv: string[]) => Promise<void>> = { ls, start, send, wait, log, stop, open };
