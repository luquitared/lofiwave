/** `lw browser`: a Chrome in the cloud, driven step by step (src/browsers.ts). Every step prints the page after it. */
import { readFileSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { call, callRaw, die, parse } from "./lw-keys";

export const BROWSER_HELP = `Cloud browsers (optional; a Chrome at Kernel, for websites that need one)
  lw browser                       is it on, which browsers are open, which sites are signed in
  lw browser open <url> [--profile <name>] [--no-submit] [--idle <seconds>]
                                   prints the browser's id and the page, with a ref (e12) for every control
  lw browser read|back|close <id>
  lw browser goto <id> <url>
  lw browser click <id> <ref>
  lw browser fill <id> <ref> "<text>"        --file <path> reads the text from a file
  lw browser select <id> <ref> "<option>"
  lw browser upload <id> <ref> <file>
  lw browser press <id> <key>                Enter, Tab, Escape…
  lw browser js <id> "<playwright code>"     \`page\` and \`context\` are there; return a value
  lw browser shot <id> --to <file.png>
  lw browser view <id> [--control] [--ttl <seconds>]   a link to watch it, or with --control to use it (a credential)
  lw browser agent-browser <id> <command…>   (or: ab) run agent-browser on that browser: snapshot -i, click @e1, network
                                   requests, console… Its refs (@e1) are its own, and its close only disconnects. Needs
                                   agent-browser installed; \`agent-browser skills get core\` explains its commands
  lw browser login <site or sign-in page> [--profile <name>]
                                   a link to a live browser where a person signs in (30 minutes; run it again for a new
                                   link). Once they say they're done, open with --profile <site>
  lw browser logins [--forget <profile>]   sites someone has signed in to
  lw browser setup <key name>|off  turn it on with a Kernel API key from \`lw keys\`, or off
  Refs change when the page does: use the ones last printed. --no-submit refuses buttons that send, pay or agree.
`;

const show = (r: any) => console.log(`${r.title ? `${r.title}\n` : ""}${r.url}\n\n${r.page}`);

/** Options that would point agent-browser at some other browser, or at someone else's session. */
const ELSEWHERE = /^(--session|--namespace|--cdp|--provider|-p|--auto-connect)(=|$)/;
/** Settings of the person's own agent-browser that would do the same, or keep the cloud browser's cookies on this machine. */
const NOT_OURS = ["PROVIDER", "AUTO_CONNECT", "NAMESPACE", "PROFILE", "STATE", "RESTORE", "SESSION_NAME"];

/**
 * agent-browser on a browser opened here. The address goes in its environment on every call (not in its arguments, which
 * `ps` shows), so it reconnects by itself. While connected Kernel counts the browser as in use and bills it, so its
 * background process lets go after 5 quiet minutes.
 */
async function agentBrowser(id: string | undefined, args: string[]) {
  if (!id || !args.length) die("lw browser agent-browser <id> <command…>, like: snapshot -i");
  const bad = args.find((a) => ELSEWHERE.test(a)) ?? (args[0] === "connect" ? "connect" : null);
  if (bad) die(`${bad} doesn't go here: lw browser already connects agent-browser to ${id}`);
  // It would say it worked, but the browser is on another machine and the page gets a file it can't read.
  if (args[0] === "upload") die(`agent-browser can't send this machine's files to a cloud browser: lw browser read ${id}, then lw browser upload ${id} <ref> <file>`);
  const bin = Bun.which("agent-browser") ?? die("agent-browser isn't installed: npm install -g agent-browser (it needs no Chrome of its own for this)");
  const { url } = await call("POST", `/browsers/${encodeURIComponent(id)}/cdp`);
  const env: Record<string, string | undefined> = { AGENT_BROWSER_IDLE_TIMEOUT_MS: "300000", ...process.env, AGENT_BROWSER_SESSION: `lw-${id}`, AGENT_BROWSER_CDP: url };
  for (const k of NOT_OURS) delete env[`AGENT_BROWSER_${k}`];
  process.exitCode = await Bun.spawn([bin, ...args], { env, stdio: ["inherit", "inherit", "inherit"] }).exited;
}

export async function browserCommand(argv: string[]) {
  const [sub = "status", ...rest] = argv;
  if (sub === "agent-browser" || sub === "ab") return agentBrowser(rest[0], rest.slice(1));   // its flags are its own
  const { pos, flags } = parse(rest, ["json", "no-submit", "control"]);
  const need = (i: number, what: string) => pos[i] ?? die(`lw browser ${sub}: ${what}? (lw browser help)`);
  const act = async (b: object) => { const r = await call("POST", `/browsers/${encodeURIComponent(need(0, "which browser"))}/act`, b); if (flags.json) console.log(JSON.stringify(r)); else show(r); };
  switch (sub) {
    case "help": case "--help": case "-h": return console.log(BROWSER_HELP);
    case "status": case "ls": case "list": {
      const s = await call("GET", "/browsers");
      if (flags.json) return console.log(JSON.stringify(s, null, 2));
      if (!s.on) return console.log(`off. A person can turn it on in Settings${s.keys.length ? `, or: lw browser setup ${s.keys[0]}` : " with a Kernel API key"}`);
      console.log(`on (key: ${s.key})${s.error ? `\n${s.error}` : ""}`);
      for (const b of s.browsers) console.log(`${b.id}${b.run ? `  run ${b.run}` : ""}${b.profile ? `  profile ${b.profile}` : ""}${b.no_submit ? "  can't submit" : ""}${b.login ? "  someone is signing in" : ""}`);
      return;
    }
    case "setup": {
      const k = need(0, "which key");
      const s = await call("PUT", "/browsers/setup", { key: k === "off" ? null : k });
      return console.log(s.on ? `on (key: ${s.key})` : "off");
    }
    case "open": {
      const r = await call("POST", "/browsers", { url: need(0, "which page"), profile: flags.profile, no_submit: Boolean(flags["no-submit"]) || process.env.LW_BROWSER_NO_SUBMIT === "1", ...(flags.idle ? { idle_sec: Number(flags.idle) } : {}) });
      if (flags.json) return console.log(JSON.stringify(r));
      console.log(`browser ${r.id}${r.no_submit ? " (can't submit)" : ""}`);
      return show(r);
    }
    case "read": case "back": return act({ do: sub });
    case "goto": return act({ do: "goto", url: need(1, "which page") });
    case "click": return act({ do: "click", ref: need(1, "which ref") });
    case "fill": return act({ do: "fill", ref: need(1, "which ref"), text: flags.file ? readFileSync(resolve(flags.file), "utf8").replace(/\r?\n$/, "") : need(2, "what text") });
    case "select": return act({ do: "select", ref: need(1, "which ref"), text: need(2, "which option") });
    case "press": return act({ do: "press", key: need(1, "which key") });
    case "upload": { const f = resolve(need(2, "which file")); return act({ do: "upload", ref: need(1, "which ref"), name: basename(f), data: readFileSync(f).toString("base64") }); }
    case "js": {
      const r = await call("POST", `/browsers/${encodeURIComponent(need(0, "which browser"))}/act`, { do: "js", code: need(1, "what code") });
      return console.log(typeof r.result === "string" ? r.result : JSON.stringify(r.result, null, 2));
    }
    case "shot": {
      const to = resolve(flags.to ?? die("lw browser shot <id> --to <file.png>"));
      writeFileSync(to, new Uint8Array(await (await callRaw("POST", `/browsers/${encodeURIComponent(need(0, "which browser"))}/screenshot`, {})).arrayBuffer()));
      return console.log(to);
    }
    case "view": {
      const r = await call("POST", `/browsers/${encodeURIComponent(need(0, "which browser"))}/view`, { control: Boolean(flags.control), ...(flags.ttl ? { ttl_sec: Number(flags.ttl) } : {}) });
      return console.log(r.url);
    }
    case "login": {
      const r = await call("POST", "/browsers/logins", { url: need(0, "which site"), profile: flags.profile });
      if (flags.json) return console.log(JSON.stringify(r));
      return console.log(`${r.url}\nfor a person to sign in to ${r.site}, until ${r.expires_at}. Once they say they are done: lw browser open https://${r.site} --profile ${r.profile}`);
    }
    case "logins": {
      if (flags.forget) { await call("DELETE", `/browsers/logins/${encodeURIComponent(flags.forget)}`); return console.log("forgotten"); }
      const l = await call("GET", "/browsers/logins");
      if (flags.json) return console.log(JSON.stringify(l, null, 2));
      return console.log(l.length ? l.map((c: any) => `${c.profile}  saved ${c.updated_at}`).join("\n") : "no sites signed in (lw browser login <site>)");
    }
    case "close": await call("DELETE", `/browsers/${encodeURIComponent(need(0, "which browser"))}`); return console.log("closed");
    default: die(`unknown: lw browser ${sub} (lw browser help)`);
  }
}
