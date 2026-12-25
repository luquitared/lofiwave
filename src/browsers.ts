/**
 * Cloud browsers (optional, off until someone turns it on in Settings or with `lw browser setup`): agents drive a
 * Chrome that runs at Kernel (https://www.kernel.sh) instead of on this machine, through `lw browser`.
 *
 * The API key is one of the keys in Keys; the `browser_key` setting names it. Only this file reads it, so a run never
 * holds it. Only browsers lofiwave opened (tagged `lofiwave`) can be listed, driven or closed from here: the account may
 * have others. A browser opened with `no_submit` refuses clicks whose real label sends, pays or agrees to something,
 * and Enter and scripts, which could do the same unseen. That is a safety net for unattended runs, not a sandbox.
 */
import { ApiError } from "./runner";
import { getSecret, listSecrets, readValue, type Who } from "./secrets";
import { getSetting, setSetting } from "./settings";

const API = (process.env.KERNEL_BASE_URL?.trim() || "https://api.onkernel.com").replace(/\/+$/, "");
const SETTING = "browser_key";

export const browsersOn = () => Boolean(getSetting(SETTING));

async function kernel(method: string, path: string, body: unknown, key: string, timeoutMs = 90_000): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(`${API}${path}`, {
      method, signal: AbortSignal.timeout(timeoutMs),
      headers: { authorization: `Bearer ${key}`, ...(body === undefined || body instanceof Uint8Array ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : body instanceof Uint8Array ? body as any : JSON.stringify(body),
    });
  } catch (e: any) { throw new ApiError(502, `can't reach Kernel: ${e?.message ?? e}`); }
  if (res.ok) return res;
  const text = await res.text();
  let msg = text.slice(0, 300);
  try { const d = JSON.parse(text); msg = d.message ?? d.error?.message ?? d.error ?? msg; } catch { /* plain text */ }
  if (res.status === 401) throw new ApiError(400, `Kernel refused the API key: ${msg}`);
  throw new ApiError(res.status === 404 || res.status === 409 || res.status === 429 ? res.status : 502, `Kernel: ${msg}`);
}

function keyValue(who: Who, detail: string): string {
  const name = getSetting(SETTING);
  if (!name) throw new ApiError(409, "cloud browsers are off on this machine: turn them on in Settings, or with `lw browser setup <key name>`");
  return readValue(name, "env", who, `cloud browser: ${detail}`).value;
}

/** Turn it on with a key from Keys, once Kernel has accepted it; null turns it off (the key stays in Keys). */
export async function setupBrowsers(name: string | null, who: Who) {
  if (name === null) { setSetting(SETTING, null); return; }
  const key = getSecret(name);
  await kernel("GET", "/browsers?limit=1", undefined, readValue(key.name, "env", who, "cloud browser: setup").value, 20_000);
  setSetting(SETTING, key.name);
}

// ---------------------------------------------------------------- browsers

type Browser = { session_id: string; name?: string; created_at: string; timeout_seconds: number; tags?: Record<string, string>; profile?: { name?: string } };
const out = (b: Browser) => ({
  id: b.session_id, created_at: b.created_at, profile: b.profile?.name ?? b.tags?.profile ?? null,
  run: Number(b.tags?.run) || null, no_submit: b.tags?.no_submit === "1", login: b.tags?.login === "1", idle_sec: b.timeout_seconds,
});

const ID = /^[A-Za-z0-9_-]{6,80}$/;
/** Tags don't change after a browser is made, so one lookup per browser is enough. */
const known = new Map<string, ReturnType<typeof out>>();
async function owned(id: string, key: string, use = true) {
  const b = await lookup(id, key);
  if (use && b.login) throw new ApiError(403, "someone is signing in there: it can't be read or driven. Open the profile once they say they're done");
  return b;
}
async function lookup(id: string, key: string) {
  if (!ID.test(id)) throw new ApiError(400, "bad browser id");
  const hit = known.get(id);
  if (hit) return hit;
  const b = (await (await kernel("GET", `/browsers/${id}`, undefined, key)).json()) as Browser;
  if (b.tags?.by !== "lofiwave") throw new ApiError(404, `browser ${id} wasn't opened by lofiwave`);
  if (known.size > 500) known.clear();
  known.set(id, out(b));
  return out(b);
}

export async function browsersOut(who: Who) {
  const name = getSetting(SETTING);
  const base = { on: Boolean(name), key: name, keys: listSecrets("kernel").map((k) => k.name) };
  if (!name) return { ...base, browsers: [], error: null };
  try {
    const list = (await (await kernel("GET", "/browsers?limit=100", undefined, keyValue(who, "list"), 20_000)).json()) as Browser[];
    return { ...base, browsers: list.filter((b) => b.tags?.by === "lofiwave").map(out), error: null };
  } catch (e: any) { return { ...base, browsers: [], error: String(e?.message ?? e) }; }
}

const PROFILE = /^[A-Za-z0-9._-]{1,255}$/;
export function webUrl(v: string): string {
  let u: URL;
  try { u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(v) ? v : `https://${v}`); } catch { throw new ApiError(400, `"${v}" isn't a URL`); }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new ApiError(400, "only http and https pages");
  return u.href;
}

export async function openBrowser(o: { url: string; profile?: string; no_submit?: boolean; idle_sec?: number }, who: Who) {
  const url = webUrl(o.url);
  if (o.profile && !PROFILE.test(o.profile)) throw new ApiError(400, "a profile name has letters, digits and . _ - only");
  const idle = Math.min(Math.max(o.idle_sec ?? 600, 60), 259_200);
  const key = keyValue(who, `open ${new URL(url).hostname}`);
  if (o.profile) {   // someone has just signed in: closing that browser is what saves it
    const l = await openLogin(o.profile, key);
    if (l) await kernel("DELETE", `/browsers/${l.session_id}`, undefined, key);
  }
  const b = (await (await kernel("POST", "/browsers", {
    timeout_seconds: idle, challenge_handling: { enabled: true }, proxy: { mode: "auto" },
    ...(o.profile ? { profile: { name: o.profile } } : {}),
    tags: { by: "lofiwave", ...(who.run ? { run: String(who.run) } : {}), ...(o.no_submit ? { no_submit: "1" } : {}), ...(o.profile ? { profile: o.profile } : {}) },
  }, key)).json()) as Browser;
  known.set(b.session_id, out(b));
  try { return { ...out(b), ...(await act(b.session_id, { do: "goto", url }, who)) }; }
  catch (e: any) { throw new ApiError(e?.status ?? 502, `browser ${b.session_id} is open, but the page didn't load: ${e?.message ?? e}`); }
}

export async function closeBrowser(id: string, who: Who) {
  const key = keyValue(who, "close");
  await owned(id, key, false);
  await kernel("DELETE", `/browsers/${id}`, undefined, key);
  known.delete(id);
}

/** A link that shows the browser live; with `control`, whoever has it can also click and type. It is a credential. */
export async function viewUrl(id: string, control: boolean, ttlSec: number, who: Who) {
  const key = keyValue(who, "live view");
  await owned(id, key);
  const v: any = await (await kernel("POST", `/browsers/${id}/live_view`, { scope: control ? "control" : "read", ttl_seconds: ttlSec }, key)).json();
  return { url: v.url as string, expires_at: v.expires_at ?? null, control };
}

/**
 * Where a CDP client (agent-browser, through `lw browser agent-browser`) connects. The address is a credential for this
 * one browser, not the API key. Over CDP nothing checks what is clicked, so a no-submit browser doesn't give it out.
 */
export async function cdpUrl(id: string, who: Who) {
  const key = keyValue(who, "agent-browser");
  if ((await owned(id, key)).no_submit) throw new ApiError(403, "this browser may not submit, and agent-browser would get around that: use lw browser click, fill and select");
  const b: any = await (await kernel("GET", `/browsers/${id}`, undefined, key)).json();
  if (!b.cdp_ws_url) throw new ApiError(502, "Kernel gave no address to connect to");
  return { url: b.cdp_ws_url as string };
}

export async function screenshot(id: string, who: Who) {
  const key = keyValue(who, "screenshot");
  await owned(id, key);
  return new Uint8Array(await (await kernel("POST", `/browsers/${id}/computer/screenshot`, {}, key)).arrayBuffer());
}

// ---------------------------------------------------------------- driving a page

/** Labels that send, pay for, delete or agree to something. "Continue" and "Next" are fine: they lead to the review. */
export const COMMITS = /\b(submit|send|publish|post|pay|purchase|buy|place (your |my )?order|order now|confirm|delete|accept|agree|book now|complete (my |your )?(booking|purchase|order)|reserve|transfer|donate|subscribe|unsubscribe|sign up|create (an |my )?account|cancel (my |your |the |this )?(order|booking|reservation|subscription|trip|flight|plan))\b/i;
/** The same for a plain link, which only opens a page ("Submit a claim"): just the ones that act when opened. */
export const COMMITS_LINK = /\b(unsubscribe|confirm|delete|accept|agree)\b/i;

export type Act =
  | { do: "goto"; url: string } | { do: "read" } | { do: "back" }
  | { do: "click"; ref: string } | { do: "fill"; ref: string; text: string } | { do: "select"; ref: string; text: string }
  | { do: "press"; key: string } | { do: "js"; code: string } | { do: "upload"; ref: string; name: string; data: Uint8Array };

const REF = /^[A-Za-z0-9]{1,24}$/;
const js = JSON.stringify;
/** Runs in Kernel's VM with Playwright's `page` and `context`. The newest tab is the one worked on. */
const HEAD = `const p = context.pages().at(-1) ?? page; p.setDefaultTimeout(12000);
const settle = async () => { await p.waitForLoadState("domcontentloaded", { timeout: 8000 }).catch(() => {}); await p.waitForTimeout(600); };
const look = async () => { const q = context.pages().at(-1) ?? p; return { url: q.url(), title: await q.title().catch(() => ""), page: await q.locator("body").ariaSnapshot({ mode: "ai" }) }; };
const at = async (ref) => { const l = p.locator("aria-ref=" + ref); if (!(await l.count().catch(() => 0))) throw new Error("nothing on the page has ref " + ref + " now: read the page again"); return l; };
`;

/** The guard runs next to the click, on the element itself, so what an agent says it is clicking doesn't matter. */
export function script(a: Act, noSubmit: boolean): string {
  if ("ref" in a && !REF.test(a.ref)) throw new ApiError(400, `"${a.ref}" isn't a ref: use one from the page, like e12`);
  if (noSubmit && (a.do === "js" || a.do === "press")) throw new ApiError(403, `this browser may not submit, so ${a.do === "js" ? "scripts are" : "key presses are"} off: use click, fill and select`);
  if (noSubmit && a.do === "fill" && /[\r\n]$/.test(a.text)) throw new ApiError(403, "this browser may not submit: drop the line break at the end");
  const refuse = `const [label, link] = await l.evaluate((e) => { const c = e.closest("button,a,input,[role=button],[role=link],label") ?? e; const link = c.tagName === "A" && /^https?:/.test(c.href) && c.href.split("#")[0] !== location.href.split("#")[0]; return [[c.getAttribute("aria-label"), c.innerText, c.tagName === "INPUT" && /^(submit|button|image)$/.test(c.type) ? c.value || c.alt || "Submit" : "", c.title].filter(Boolean).join(" ").replace(/\\s+/g, " ").trim().slice(0, 200) || (c.type === "submit" ? "Submit" : ""), link]; });
if (new RegExp(link ? ${js(COMMITS_LINK.source)} : ${js(COMMITS.source)}, "i").test(label)) return { refused: label };\n`;
  switch (a.do) {
    case "goto": return `${HEAD}await p.goto(${js(webUrl(a.url))}, { waitUntil: "domcontentloaded", timeout: 40000 }); await settle(); return await look();`;
    case "back": return `${HEAD}await p.goBack().catch(() => {}); await settle(); return await look();`;
    case "read": return `${HEAD}return await look();`;
    case "click": return `${HEAD}const l = await at(${js(a.ref)});\n${noSubmit ? refuse : ""}await l.click(); await settle(); return await look();`;
    case "fill": return `${HEAD}await (await at(${js(a.ref)})).fill(${js(a.text)}); return await look();`;
    case "select": return `${HEAD}await (await at(${js(a.ref)})).selectOption(${js(a.text)}); await settle(); return await look();`;
    case "press": return `${HEAD}await p.keyboard.press(${js(a.key)}); await settle(); return await look();`;
    case "upload": return `${HEAD}await (await at(${js(a.ref)})).setInputFiles(${js(vmPath(a.name))}); await settle(); return await look();`;
    case "js": return a.code;
  }
}
const vmPath = (name: string) => `/tmp/lofiwave-upload/${name.replace(/^.*[\\/]/, "").replace(/[^A-Za-z0-9._ -]/g, "_").replace(/^\.+/, "") || "file"}`;

export async function act(id: string, a: Act, who: Who): Promise<any> {
  const key = keyValue(who, a.do);
  const b = await owned(id, key);
  const code = script(a, b.no_submit);
  if (a.do === "upload") {
    await kernel("PUT", `/browsers/${id}/fs/create_directory`, { path: "/tmp/lofiwave-upload" }, key);
    await kernel("PUT", `/browsers/${id}/fs/write_file?path=${encodeURIComponent(vmPath(a.name))}`, a.data, key);
  }
  const r: any = await (await kernel("POST", `/browsers/${id}/playwright/execute`, { code, timeout_sec: 60 }, key)).json();
  if (!r.success) throw new ApiError(422, String(r.error ?? "the page action failed").split("\nCall log")[0].slice(0, 600));
  if (a.do === "js") return { result: r.result ?? null };
  if (r.result?.refused !== undefined) throw new ApiError(403, `not clicked: "${r.result.refused}" would send, pay for or agree to something, and this browser may not`);
  return r.result;
}

// ---------------------------------------------------------------- sign-ins: a person signs in, the profile keeps it

/** Sites (profiles) someone has signed in to. Whether a site still accepts the session shows when you open it. */
export async function logins(who: Who) {
  const r: any = await (await kernel("GET", "/profiles?limit=100", undefined, keyValue(who, "sign-ins"))).json();
  return r.map((p: any) => ({ profile: (p.name ?? p.id) as string, updated_at: p.updated_at ?? p.created_at }));
}

const openLogin = async (profile: string, key: string) =>
  ((await (await kernel("GET", "/browsers?limit=100", undefined, key)).json()) as Browser[]).find((b) => b.tags?.by === "lofiwave" && b.tags.login === "1" && b.tags.profile === profile);

/**
 * A live browser at the site for a person to sign in to, as a link that works for half an hour. What they do is saved in
 * the profile when that browser closes: when an agent next opens the profile, or after half an hour unused. Asking
 * again while it is open gives a fresh link to the same browser.
 */
export async function startLogin(o: { url: string; profile?: string }, who: Who) {
  const url = webUrl(o.url), site = new URL(url).hostname.replace(/^www\./, "");
  const profile = o.profile || site;
  if (!PROFILE.test(profile)) throw new ApiError(400, "a profile name has letters, digits and . _ - only");
  const key = keyValue(who, `sign in to ${site}`);
  let b = await openLogin(profile, key);
  if (!b) {
    if (!(await logins(who)).some((p: any) => p.profile === profile)) await kernel("POST", "/profiles", { name: profile }, key);
    b = (await (await kernel("POST", "/browsers", {
      timeout_seconds: 1800, start_url: url, challenge_handling: { enabled: true }, proxy: { mode: "auto" },
      profile: { name: profile, save_changes: true }, tags: { by: "lofiwave", login: "1", profile, ...(who.run ? { run: String(who.run) } : {}) },
    }, key)).json()) as Browser;
  }
  const v: any = await (await kernel("POST", `/browsers/${b.session_id}/live_view`, { scope: "control", ttl_seconds: 1800 }, key)).json();
  return { id: b.session_id, site, profile, url: v.url as string, expires_at: v.expires_at as string };
}

export async function forgetLogin(profile: string, who: Who) {
  if (!PROFILE.test(profile)) throw new ApiError(400, "bad profile name");
  const key = keyValue(who, "forget sign-in");
  const b = await openLogin(profile, key);
  if (b) await kernel("DELETE", `/browsers/${b.session_id}`, undefined, key);
  await kernel("DELETE", `/profiles/${profile}`, undefined, key);
}
