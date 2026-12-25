/**
 * Machine-wide settings changed from Settings in the UI or `lw` (GET/PUT /api/settings), kept in the `settings` table.
 * Unlike env vars they take effect on the next run, without restarting lofiwave. A key that was never set has no row,
 * and its env default applies.
 */
import { db, now } from "./db";

export function getSetting(key: string): string | null {
  return db.query<{ value: string }, [string]>("SELECT value FROM settings WHERE key = ?").get(key)?.value ?? null;
}
export function setSetting(key: string, value: string | null) {
  if (value === null) db.prepare("DELETE FROM settings WHERE key = ?").run(key);
  else db.prepare("INSERT INTO settings (key, value, updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at").run(key, value, now());
}

/**
 * What an interactive run does on this machine's desktop besides its tmux session:
 * - "managed": nothing; it lives in lofiwave (the browser terminal, Chat, `tmux -L lofiwave attach -t ac-<run>`). The default.
 * - "window": a new terminal window attached to the session.
 * - "tab": a new tab in the terminal's frontmost window (a new window when there is none, or the terminal can't do tabs).
 */
export const TERMINAL_MODES = ["managed", "window", "tab"] as const;
export type TerminalMode = (typeof TERMINAL_MODES)[number];
export const isTerminalMode = (v: unknown): v is TerminalMode => TERMINAL_MODES.includes(v as TerminalMode);

/** $OPEN_TERMINAL: the terminal app to use (`auto`: the first one installed), or `none`. "" when it isn't set. */
export const envTerminal = () => (process.env.OPEN_TERMINAL ?? process.env.AGENT_CONSOLE_TERMINAL ?? "").trim().toLowerCase();
/** Does this terminal name mean "open nothing"? */
export const noTerminal = (v: string) => ["none", "off", "false", "0"].includes(v);

/** The `terminal_mode` setting; else a window when $OPEN_TERMINAL names a terminal (or `auto`); else managed. */
export function terminalMode(): { mode: TerminalMode; from: "settings" | "env" | "none" } {
  const s = getSetting("terminal_mode");
  if (isTerminalMode(s)) return { mode: s, from: "settings" };
  const env = envTerminal();
  return env ? { mode: noTerminal(env) ? "managed" : "window", from: "env" } : { mode: "managed", from: "none" };
}
