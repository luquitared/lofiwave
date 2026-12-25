/**
 * Reading Claude's TUI off its screen: the input box, and any menu it is showing. Pure, so tests can feed it captures.
 *
 * Claude's permission prompts reach the chat view through a hook (./approvals.ts), but not all of what they say does
 * (why Claude stopped, and that it will block the request by itself in two minutes), and other dialogs have no hook at
 * all ("Autocompact now defaults to…", the trust prompt, /model). Those are only on screen, so this reads them there.
 */
import { createHash } from "node:crypto";

export const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, "");
/** A full-width rule. The one above the input box carries the session's name once it has one: `──── hospital ─`. */
export const isRule = (l: string) => l.trimEnd().length >= 20 && /^─{4,}(?: \S.* ─+)?\s*$/.test(l);

export type Menu = {
  /** What it says and offers, hashed: an answer names the menu it was for, so it can't land on the next one. */
  id: string;
  title: string; body: string;
  /** Why Claude stopped, when it says (a dangerous command, one it couldn't parse). */
  warning: string;
  /** Seconds until Claude blocks the request by itself. */
  blocks_in?: number;
  options: { label: string; hint?: string }[];
  selected: number;
  /** Esc closes it. */
  cancel: boolean;
};

const indentOf = (l: string) => l.length - l.trimStart().length;
const NUMBERED = /^\d+\.\s+\S/;

/** The menu on screen, or null. Only call it when there's no input box: the `/` list under one looks like a menu. */
export function parseMenu(plain: string[]): Menu | null {
  let sel = -1, m: RegExpExecArray | null = null;
  for (let i = plain.length - 1; i >= 0 && sel < 0; i--) { m = /^(\s*[❯›]\s+)\S/.exec(plain[i]); if (m) sel = i; }
  if (!m || plain.slice(sel + 1).some(isRule)) return null; // a sent message in the conversation above, not a menu
  const col = m[1].length;
  const textAt = (i: number) => (i === sel ? plain[i].slice(col) : plain[i].trim());
  const numbered = NUMBERED.test(textAt(sel));
  const isOption = (i: number) => i === sel || (numbered ? Math.abs(indentOf(plain[i]) - col) <= 1 && NUMBERED.test(plain[i].trim()) : Boolean(plain[i].trim()) && indentOf(plain[i]) === col);
  const rows = [sel];
  for (const step of [-1, 1]) {
    for (let i = sel + step; i >= 0 && i < plain.length; i += step) {
      if (isOption(i)) { if (step < 0) rows.unshift(i); else rows.push(i); }
      // Numbered options may have descriptions under them and blank lines between; plain ones are one block.
      else if (!numbered || (plain[i].trim() && indentOf(plain[i]) <= col)) break;
    }
  }
  if (rows.length < 2) return null;
  const options = rows.map((i) => {
    const [label, ...rest] = textAt(i).replace(NUMBERED, (s) => s.replace(/^\d+\.\s+/, "")).trim().split(/\s{2,}/);
    return { label: label.replace(/\s*[✔✓]$/, ""), ...(rest.length ? { hint: rest.join(" ") } : {}) };
  });
  // Enter ticks a box there rather than answering.
  if (options.some((o) => /^(\[.?\]|[☐☑☒◯◉])/.test(o.label))) return null;

  let top = rows[0] - 1;
  while (top >= 0 && !isRule(plain[top])) top--;
  let region = plain.slice(top + 1, rows[0]);
  const timer = /automatically block this request in (\d+):(\d\d)/;
  const t = timer.exec(region.join("\n"));
  region = region.filter((l) => !timer.test(l));
  // A permission prompt: title, ╌╌╌, what it wants to run, ╌╌╌, why it stopped, the question.
  const lastDash = region.findLastIndex((l) => /^\s*╌{10,}/.test(l));
  const warning = lastDash < 0 ? "" : region.slice(lastDash + 1).filter((l) => /^\s*│/.test(l)).map((l) => l.replace(/^\s*│\s?/, "").trim()).join(" ").trim();
  if (warning) region = region.filter((l, i) => i < lastDash || !/^\s*│/.test(l));
  const text = region.filter((l) => !/^\s*╌{10,}/.test(l)).map((l) => (/^\s*│/.test(l) ? l.replace(/^\s*│\s?/, "") : l.replace(/^ {1,2}/, "")).trimEnd());
  while (text.length && !text[0].trim()) text.shift();
  const title = text.shift()?.trim() ?? "";
  const pad = Math.min(...text.filter((l) => l.trim()).map(indentOf), 99);
  const body = text.map((l) => l.slice(pad)).join("\n").replace(/\n{3,}/g, "\n\n").trim();
  // Not its spacing: the countdown line goes away at the first key, and the blank lines around it change.
  const id = createHash("sha256").update(JSON.stringify([title, body.replace(/\s+/g, " "), warning, options.map((o) => o.label)])).digest("hex").slice(0, 16);
  return {
    id, title, body, warning, ...(t ? { blocks_in: Number(t[1]) * 60 + Number(t[2]) } : {}), options, selected: rows.indexOf(sel),
    cancel: /\besc to (?:cancel|close|exit|go back)/i.test(plain.slice(rows.at(-1)! + 1).join("\n")),
  };
}

/**
 * Text that was in the box ahead of what we just pasted, or "" when ours is first. `box` is wrapped by the TUI and a
 * long paste shows as a marker, so it compares without whitespace. Our own image chips don't count.
 */
export function textBefore(box: string, ours: string): string {
  const squash = (s: string) => s.replace(/\s+/g, "");
  const marker = box.search(/\[Pasted text #\d+/);
  const at = squash(box).indexOf(squash(ours).slice(0, 24));
  let before = "";
  if (at > 0) { let n = 0, i = 0; for (; i < box.length && n < at; i++) if (/\S/.test(box[i])) n++; before = box.slice(0, i); }
  else if (at < 0 && marker > 0) before = box.slice(0, marker);
  return before.replace(/\[Image #\d+\]/g, "").trim();
}

/**
 * What's in the TUI's input box, from a capture with colors (`capture-pane -e`): the lines between the last two
 * horizontal rules, the first one starting with the prompt mark (❯, or ! in shell mode). The empty box shows a dim
 * placeholder, which isn't a draft. Null when there's no input box (a dialog or menu has the screen); "tall" when its
 * bottom is there but its top is above the capture, so the caller should look further up.
 */
export function parseDraft(lines: string[]): string | null | { tall: true } {
  const plain = lines.map(stripAnsi);
  const bottom = plain.findLastIndex(isRule);
  if (bottom < 0) return null;
  let top = bottom - 1;
  while (top >= 0 && !isRule(plain[top])) top--;
  const first = top < 0 ? null : /^([❯>!])\s?(.*)$/.exec(plain[top + 1]);
  if (!first || bottom - top < 2) {
    // Every row of a draft after its first is indented by two; Claude's mode line is under the box.
    const under = plain.slice(bottom + 1).filter((l) => l.trim());
    const rows = plain.slice(top + 1, bottom);
    const tall = top < 0 && rows.length > 0 && rows.every((l) => !l.trim() || l.startsWith("  ")) && /⏵|⏸|shift\+tab|for shortcuts|shell mode/.test(under.join("\n"));
    return tall ? { tall: true } : null;
  }
  // A dim run right after the prompt mark is the placeholder ("Try …", "Press up to edit queued messages", or a
  // suggested next prompt). While the terminal has focus, Claude draws its cursor on the placeholder's first
  // character (inverse), so the dim starts one character later.
  const raw = lines[top + 1];
  const lead = /^(?:\s|\x1b\[[0-9;]*m)*(?:(?<=\x1b\[7m)[^\x1b](?:\x1b\[[0-9;]*m)*)?/u.exec(raw.slice(raw.indexOf(first[1]) + first[1].length))![0];
  if (/\x1b\[(?:[0-9;]*;)?2(?:;[0-9;]*)?m/.test(lead)) return "";
  const body = [first[2], ...plain.slice(top + 2, bottom).map((l) => l.replace(/^  /, ""))].join("\n").replace(/\s+$/, "");
  return first[1] === "!" ? `!${body}` : body;
}
