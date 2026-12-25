// Claude's screen, read back: whose text is in the input box, and which menu is showing. Shapes captured from 2.1.358.
import { test, expect } from "bun:test";
import { isRule, parseDraft, parseMenu, textBefore } from "../src/chat/screen";
import { activeChain, ingest, project, type Rec } from "../src/chat/claude";

const R = "─".repeat(100), D = "╌".repeat(100);
const MODE = "  ⏵⏵ auto mode on (shift+tab to cycle)";
const lines = (s: string) => s.split("\n");

test("a named session's border is still a border", () => {
  expect(isRule(`${"─".repeat(89)} hospital ─`)).toBe(true);
  expect(isRule("── not a border ──")).toBe(false);
  expect(isRule("  ├──────────────────────┼──────────────────────┤")).toBe(false);
  expect(parseDraft([`${"─".repeat(89)} hospital ─`, "❯ their draft", R, MODE])).toBe("their draft");
  expect(parseDraft([`${"─".repeat(89)} hospital ─`, "❯ \x1b[2mTry \"fix lint errors\"\x1b[0m", R, MODE])).toBe("");
});

test("a draft taller than the screen is a draft, not a dialog", () => {
  const rows = Array.from({ length: 30 }, (_, i) => `  row ${i}`);
  expect(parseDraft([...rows, R, MODE])).toEqual({ tall: true });
  expect(parseDraft([R, "❯ first", ...rows, R, MODE])).toBe(["first", ...rows.map((r) => r.slice(2))].join("\n"));
  // One rule with a dialog under it isn't.
  expect(parseDraft(["  some reply", R, "  Select model", "  ❯ 1. Opus", "    2. Haiku"])).toBe(null);
});

const removal = (sel = 0, clock = "1:58") => lines(`❯ an earlier message

⏺ Bash(cd $D; ls…)
  ⎿  Waiting…

${R}
 Bash command

 List and clear the folder

${D}
 │ cd $D; ls; rm -rf $D/*
${D}

 │ Claude Code can't be sure it read this command the way the shell will, so it can't rule out a dangerous removal. Read the
 │ command.
 ⚠ Claude Code will automatically block this request in ${clock}, to avoid holding up an unattended session

 Do you want to proceed?
 ${sel ? " " : "❯"} 1. Yes
 ${sel ? "❯" : " "} 2. No

 tab to amend · esc to cancel`);

test("a dangerous-removal prompt: the command, the warning, the countdown, the options", () => {
  const m = parseMenu(removal())!;
  expect(m.title).toBe("Bash command");
  expect(m.body).toContain("cd $D; ls; rm -rf $D/*");
  expect(m.body).not.toContain("can't be sure");
  expect(m.warning).toBe("Claude Code can't be sure it read this command the way the shell will, so it can't rule out a dangerous removal. Read the command.");
  expect(m.blocks_in).toBe(118);
  expect(m.options.map((o) => o.label)).toEqual(["Yes", "No"]);
  expect([m.selected, m.cancel]).toEqual([0, true]);
  // Same menu while its clock runs and its selection moves.
  const later = parseMenu(removal(1, "0:09"))!;
  expect([later.id, later.selected, later.blocks_in]).toEqual([m.id, 1, 9]);
  // Any key stops the clock, and its line goes.
  const stopped = parseMenu(removal(1).flatMap((l, i, a) => (/⚠/.test(l) || (!l && /⚠/.test(a[i - 1] ?? "")) ? [] : [l])))!;
  expect([stopped.id, stopped.selected, stopped.blocks_in]).toEqual([m.id, 1, undefined]);
});

test("a notice with unnumbered options", () => {
  const m = parseMenu(lines(`  a reply

${R}
  Autocompact now defaults to 400k tokens

  Auto will now compact near 400k tokens instead of 1M. You can change your
  model's compaction threshold at any time with /autocompact.

  ❯ Apply (all models)
    Apply (Opus only)
    Keep 1M

  Enter to confirm · Esc to cancel`))!;
  expect(m.title).toBe("Autocompact now defaults to 400k tokens");
  expect(m.options.map((o) => o.label)).toEqual(["Apply (all models)", "Apply (Opus only)", "Keep 1M"]);
  expect([m.warning, m.blocks_in, m.selected]).toEqual(["", undefined, 0]);
});

test("numbered options with descriptions, and what isn't a menu", () => {
  const m = parseMenu(lines(`${R}\n  Select model\n\n    1. Default (recommended)  Sonnet, for simpler tasks\n    2. Opus                   For complex work\n       more about it\n  ❯ 3. Haiku ✔                Fastest\n\n  enter to save · esc to cancel`))!;
  expect(m.options).toEqual([{ label: "Default (recommended)", hint: "Sonnet, for simpler tasks" }, { label: "Opus", hint: "For complex work" }, { label: "Haiku", hint: "Fastest" }]);
  expect(m.selected).toBe(2);
  expect(parseMenu([" ❯ a message", "", "⏺ a reply", R])).toBe(null);
  expect(parseMenu([R, "  Pick some", "", "  ❯ [ ] one", "    [x] two"])).toBe(null);
});

test("someone else's text ahead of ours in the box", () => {
  expect(textBefore("their half-written draftreply with just ok", "reply with just ok")).toBe("their half-written draft");
  expect(textBefore("their draft that\nwrapsreply with\njust ok", "reply with just ok")).toBe("their draft that\nwraps");
  expect(textBefore("their draft[Pasted text #2 +40 lines]", "a long\npaste")).toBe("their draft");
  expect(textBefore("reply with just ok", "reply with just ok")).toBe("");
  expect(textBefore("[Pasted text #1 +40 lines]", "a long\npaste")).toBe("");
  expect(textBefore("[Image #1] look at this", "look at this")).toBe("");
});

const run = (rows: any[]) => {
  const byUuid = new Map<string, Rec>(), order: string[] = [];
  for (const e of rows) { const r = ingest(e, { offset: 0, length: 0 } as any); if (r) { byUuid.set(r.uuid, r); order.push(r.uuid); } }
  return project(activeChain(byUuid, order)) as any[];
};
const u = (uuid: string, parentUuid: string | null, content: string, more = {}) => ({ uuid, parentUuid, type: "user", timestamp: "2026-12-24T10:00:00Z", message: { role: "user", content }, ...more });

test("/compact is one divider, and what was said before it stays", () => {
  const items = run([
    u("a", null, "hello"),
    { uuid: "b", parentUuid: "a", type: "assistant", message: { content: [{ type: "text", text: "hi" }] } },
    { uuid: "c", parentUuid: null, logicalParentUuid: "never-written", type: "system", subtype: "compact_boundary", content: "Conversation compacted", compactMetadata: { trigger: "manual", preTokens: 176203, postTokens: 15995, durationMs: 30691 } },
    u("d", "c", "This session is being continued…", { isCompactSummary: true }),
    u("e", "d", "caveat", { isMeta: true }),
    u("f", "e", "<command-name>/compact</command-name><command-message>compact</command-message><command-args>keep the plan</command-args>"),
    u("g", "f", "<local-command-stdout>\x1b[2mCompacted (ctrl+o to see full summary)\x1b[22m</local-command-stdout>"),
    u("h", "g", "next"),
  ]);
  expect(items.map((i) => i.event ?? i.kind)).toEqual(["user", "assistant", "compact", "user"]);
  expect(items[2]).toMatchObject({ detail: "This session is being continued…", auto: false, preTokens: 176203, postTokens: 15995, durationMs: 30691, instructions: "keep the plan" });
  expect(new Set(items.map((i) => i.turnId)).size).toBe(3);
});
