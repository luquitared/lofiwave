# Rendered view: a chat UI you can toggle with the terminal

Status: **phases 1–5 built** (2026-10-09: read-only chat view, `src/chat/`, `public/chat.js`; 2026-10-11: the
composer, `src/chat/input.ts`; 2026-10-11: approvals, `src/chat/approvals.ts`; 2026-10-11: the files panel,
`src/chat/files.ts`; 2026-10-17: live polish, `src/chat/live.ts`, `src/chat/checkpoints.ts`); phase 6 open.
Tracked as issues.md #3. Research behind it: claude-code-viewer (upstream v0.8.2),
T3 Code (pingdotgg/t3code), claude.ai/code, the Claude Code source (2026-03 snapshot) checked against the
installed 2.1.296, and Codex CLI 0.153.4.

## What we're building

An interactive run gets a second way to look at it. **Terminal** is today's xterm.js view into the tmux pane.
**Chat** shows the same session as messages, tool cards, diffs and images, and has a composer with uploads,
approvals and file previews. You can flip between them at any time without losing anything.

It also fixes scrolling. Claude draws on the alternate screen, so tmux keeps no history, and scrolling inside
tmux moves every viewer (see `ad17cb8`, `81e63a9`). The chat view is an ordinary page, so each browser scrolls
it on its own.

## The rule everything follows

**The TUI in tmux stays the only process that runs the session. The chat view only reads files and sends
keystrokes.** Toggling changes what the browser shows. It never starts, stops or resumes anything.

Everything else in this document follows from that rule. The alternatives we rejected:

| Alternative | Why not |
|---|---|
| A `claude -p --input-format stream-json` or Agent SDK process alongside the TUI | A second process writing the same session forks the transcript, and each process keeps its own copy of the context. 2.1.296 itself "starts a copy" when you resume a session that is still running. |
| Swapping: stop the TUI, resume headless, then swap back | Loses open dialogs, background tasks, the input draft and the tmux scrollback, and takes seconds each way. |
| Headless only, the way T3 Code and claude-code-viewer do it | There would be no terminal to toggle to, and nothing to fall back on for TUI-only things such as `/config`, login, the trust prompt or menus we don't support. |

Neither T3 Code nor claude.ai/code has a terminal alongside its chat (T3's terminal is a plain shell). This
toggle is the part nobody else has.

## Architecture

```
            ┌──────────── tmux ac-<run> ─────────────┐
 browser    │  claude TUI (the only writer)          │
 ┌──────┐   └──┬───────────────┬──────────────▲──────┘
 │Term- │◄─pty─┘ (today)       │writes        │ paste-buffer -p / send-keys
 │inal  │                      ▼              │
 ├──────┤        ~/.claude/projects/…/<sid>.jsonl ──tail──┐
 │ Chat │◄──ws── chat projector ◄── ~/.claude/sessions/<pid>.json (busy|idle|waiting)
 │      │                      ◄── hooks: SessionStart, PermissionRequest (http, held open),
 └──────┘                              MessageDisplay (streaming), Stop
```

### 1. Reading the session (server, new `src/chat/`)

**Tail the transcript.** Track a byte offset and keep the trailing partial line for the next read.
claude-code-viewer re-reads the whole file on every change, and for a moment shows half-written lines as
errors; we shouldn't. Watch with `fs.watch` and also poll every 1s, because watchers drop events on some
filesystems. **If the file shrinks** (Claude removes a failed stream from the end), re-read it from the start.

Claude-specific facts the parser depends on (from the source and real transcripts):

- **Entries are written as each content block completes**, within about 100ms, so the file updates during a
  turn. Each block (thinking, text, tool_use) gets its own line with its own `uuid`, but they share
  `message.id`/`requestId`. Group by `message.id`, and pair `tool_use.id` with the `tool_use_id` on the result.
- **The file is a tree.** Rewind and edit start new branches from old `parentUuid`s in the same file. The visible
  conversation is the chain you get by walking back from the newest entry. claude-code-viewer gets this wrong
  and shows abandoned branches.
- **Compaction** writes a `system/compact_boundary` entry (`parentUuid: null`, with `logicalParentUuid`),
  followed by a user entry marked `isCompactSummary`. Show both as one divider, with the earlier
  conversation still above it. `logicalParentUuid` can name an entry that was never written (2.1.358): go on from
  the last message before the boundary.
- **`/clear` starts a new session id and a new file.** The `SessionStart` hook reports `source: clear`; the
  hook already exists in `scripts/claude-session-hook.ts`, so use it to switch which file is tailed. Don't rely
  on the pid file's `sessionId` here; the source suggests it isn't updated on `/clear`.
- **Subagents** write `<sid>/subagents/agent-<id>.jsonl` plus a `.meta.json`, and older versions write
  `agent-<id>.jsonl` next to the session file. Link each one through `toolUseResult.agentId`.
- **`toolUseResult`** carries the rich data. For Edit and Write it has `structuredPatch` hunks, which are enough
  to draw a diff (`originalFile` is often null). For Bash it has `{stdout, stderr, interrupted}`.
- **Markers in user entries:** `[Request interrupted by user…]`; `<command-name>`/`<local-command-stdout>`, or
  `system/local_command` in newer versions; `<bash-input>`/`<bash-stdout>` for `!` commands;
  `<task-notification>`; and `isMeta` entries holding expanded skill text, which should be hidden.
- **New entry types keep appearing** (2.1.296 added `cost-state`, `permission-mode`, `file-history-delta`,
  `system/turn_duration` and others). **Unknown types become a quiet "raw" row and never an error.** T3's issue
  tracker shows provider format churn breaking adapters again and again.

**Live status** comes from `~/.claude/sessions/<pid>.json`, which gives `status: busy|idle|waiting` and
`waitingFor`, for example `"approve Bash"`. I checked that it updates live on 2.1.296. Map it from the pane's
pid. This is what drives the working spinner and the "the terminal needs you" banner (see Input).

**Streaming text (later phase):** the `MessageDisplay` hook sends assistant text a paragraph at a time while it
streams (`{turn_id, message_id, index, final, delta}`). Without it, text shows up a whole block at a time, which
is acceptable for v1, because the transcript gets the message only once it's finished. **The TUI waits for this
hook before drawing each paragraph,** so lofiwave's hook has to answer at once and do its work afterwards (see
the spike results).

**Usage and context % (optional):** the statusline command receives a JSON object on each update, and an
injected statusline script can POST it to lofiwave. Todos are in `~/.claude/tasks/<sid>/*.json` and can also
be read from the TodoWrite/Task tool inputs.

### 2. The normalized model (shared with Codex)

The shape is borrowed from T3 Code (`packages/contracts/src/orchestrationV2.ts`). The server sends
**whole-item upserts keyed by id**, never deltas into the DOM. A streaming item is the same item sent again
with longer text.

```ts
type Item = {
  id: string; turnId: string; ordinal: number; parentId?: string;   // parentId = subagent / group
  status: "pending" | "running" | "waiting" | "completed" | "failed" | "interrupted";
  native: { agent: "claude" | "codex"; ref: string };               // uuid / item id, for "Raw"
  startedAt?: number; completedAt?: number;
} & (
  | { kind: "user"; text: string; images: ImageRef[]; command?: string }   // command = /slash or !bash
  | { kind: "assistant"; text: string; streaming?: boolean }
  | { kind: "thinking"; text: string; durationMs?: number }
  | { kind: "command"; label: string; command: string; output?: Omitted<string>; exitCode?: number }
  | { kind: "file_change"; path: string; op: "edit" | "write" | "delete"; added: number; removed: number; patch?: Omitted<Hunk[]> }
  | { kind: "read" | "search" | "web"; label: string; detail?: Omitted<string> }
  | { kind: "todo"; steps: { text: string; status: string }[] }
  | { kind: "plan"; markdown: string; decision?: "approved" | "rejected" }
  | { kind: "subagent"; label: string; childTurnId: string }
  | { kind: "request"; request: ApprovalRequest }   // permission / question / plan, see Input
  | { kind: "tool"; name: string; input: unknown; output?: Omitted<unknown> }  // MCP + anything unknown
  | { kind: "event"; event: "compact" | "clear" | "interrupt" | "error" | "raw"; text: string }
);
type Omitted<T> = T | { omitted: true; bytes: number };   // big payloads fetched when a row is expanded
```

Adapters emit only this model. Tool mapping for Claude:
- Bash → `command`, labelled with its `description` field the way claude.ai does it.
- Edit/Write/MultiEdit/NotebookEdit → `file_change`.
- Read → `read`; Grep/Glob → `search`; WebFetch/WebSearch → `web`.
- TodoWrite/Task* → `todo`.
- Task/Agent → `subagent`.
- ExitPlanMode → `plan`.
- Everything else, including `mcp__*` → `tool`.

The UI checks a `capabilities` object (`streaming`, `approvals`, `images`, `interrupt`), never the agent's name.

### 3. Getting it to the browser

Add a WebSocket at `/api/runs/:id/chat`, using the same `identify()` auth and same-origin check as `/tty`.
- **On connect:** send the active chain's last N turns plus a cursor. "Load earlier" fetches older turns over
  HTTP.
- **Large payloads:** command output above about 8KB, patches, file bodies and images arrive as `omitted` and
  are fetched with `GET /api/runs/:id/chat/blob/:itemId`. Images from the transcript are base64 data; serve them
  as blobs and never inline them.
- **Not tied to runs:** the projector also works for sessions lofiwave didn't start, such as those on the Agents
  tab. Those are read-only, because there's no tmux pane to type into.

### 4. Input: the composer types into the TUI

Everything goes through the run's tmux pane, which gets a new helper in `runner.ts`:

- **Text:** `tmux load-buffer` then `paste-buffer -p` (bracketed paste, so multi-line text arrives as one
  paste), then `send-keys Enter`. Do **not** use `send-keys -l` for multi-line text, because each newline would
  submit.
- **While busy:** the Claude TUI queues a message typed during a turn. Show it as "queued" until it appears in
  the transcript, using T3's optimistic-row approach and claude-code-viewer's "drop the optimistic row when a
  matching real user entry lands".
- **Interrupt:** `send-keys Escape`. The Stop button is shown only while the status is `busy`.
- **A draft already in the TUI's input box:** if someone typed in the terminal and didn't submit, our paste
  gets appended to it. Before sending, `capture-pane` the input line; if it isn't empty, ask "Terminal has an
  unsent draft: keep / replace / append / cancel" (keep = Claude's stash, `C-s`, which it restores after the send;
  replace = `C-u` first). Look again after the paste and before Enter: text typed at the same moment isn't drawn yet
  the first time.
- **Slash commands and `!`:** pass through as text. Commands that open TUI menus (`/config`, `/model` with no
  argument, `/resume`, `/login`) get a hint that switches to the terminal. A `/` autocomplete list comes from
  `~/.claude/commands`, `.claude/commands`, skills, and a built-in list.

**Images and files:** the Claude TUI turns any pasted absolute path ending in
`.png/.jpg/.jpeg/.gif/.webp` into an image attachment. The rule is in `usePasteHandler.ts` and unchanged in
2.1.296. Confirmed live: it has to be a bracketed paste (`paste-buffer -p`), since `send-keys -l` leaves the
path as text. Paths with spaces work. Pasting text and a path together also attaches the image, but the TUI
moves the `[Image #N]` chip to the front, so paste each image on its own as step 3 says.
1. The browser uploads by drag-drop, paste or the `+` button to `POST /api/runs/:id/uploads`. Enforce a
   size cap.
2. The server saves it to `data/uploads/<run>/<sha>.<ext>` with mode 600.
3. The composer shows a thumbnail chip. On send, paste the path, wait until `[Image #N]` appears in the pane,
   then paste the text and press Enter.
4. Other formats:
   - HEIC: convert with `sips` on macOS, and refuse on Linux unless an encoder is available.
   - PDFs and text files: send as `@/abs/path`.
   - Anything else: upload it and insert the path as text.
5. Clean up uploads after the run ends, using the same retention as logs.

**Approvals, questions and plan approval:** start Claude with an injected `--settings` that adds a
`PermissionRequest` hook calling lofiwave. Use an `http` hook: it needs no `allowedHttpHookUrls` entry, and
`"Authorization": "Bearer $AGENT_CONSOLE_TOKEN"` works with `"allowedEnvVars": ["AGENT_CONSOLE_TOKEN"]`.
The injected hooks run alongside the user's own hooks and the project's (they merge, they don't replace).
- **How it works:** lofiwave holds the request open, shows a card above the composer (T3's pattern, with keys
  1–9 for options), and answers with `{behavior:"allow"|"deny", updatedInput?, updatedPermissions?, message?}`.
  The TUI shows the same dialog at the same time, and whichever is answered first wins; Claude removes the other
  (`interactiveHandler.ts`, the `claim()` race).
- **AskUserQuestion:** allow with `updatedInput.answers = {"<question>": "<label>"}` (confirmed: the TUI then
  shows "User answered Claude's questions"). For multiple choices, separate the labels with commas.
- **Plan approval (ExitPlanMode):** allow with `updatedPermissions: [{type:"setMode", mode, destination:"session"}]`
  to pick the mode after the plan, or deny with a `message` to give feedback.
- **The hook input has no `tool_use_id`,** so match it to the open tool_use by tool name and input.
- **If the terminal answers first,** clear the card once the matching tool_result appears or the status leaves
  `waiting`. Then answer the orphaned hook request with no decision.
- **Holding requests open:** cap the hold below the hook timeout (default 10 min). Return no decision on timeout
  so the TUI dialog keeps working.

**"The terminal needs you."** When `status === "waiting"` but no web card matches `waitingFor`, show a banner
with the `waitingFor` text, a live `capture-pane` snapshot of the bottom of the screen, and a button that
switches to the terminal. Unknown dialogs, the folder-trust prompt, login and `/config` all land here. This
fallback is what makes the long tail of edge cases safe to ship incrementally.

When the dialog is a plain menu, the banner has its options as buttons (`src/chat/screen.ts` reads them off the
screen; `chatMenu` walks the selection there, checking after each key). Seen on 2.1.358: a named session has its name
in the input box's top border; the first key in a permission prompt stops its countdown and removes that line; and an
Enter within a few milliseconds of another key is ignored. The warning on a dangerous command and its two-minute
auto-block are only on screen, not in the `PermissionRequest` hook, so cards read them from there too.

### 5. Frontend

The frontend stays vanilla JS with vendored libraries and no build step, matching `public/vendor`. That means
adding:
- **marked** and **DOMPurify** for markdown. Always sanitize, because transcript text is untrusted.
- **highlight.js** with a handful of languages.
- **A small diff renderer** working from `structuredPatch`.

Long sessions show only the last N turns with "Load earlier", rather than a virtualization library. (Turns
once had `content-visibility: auto` as well; it made the chat jump while scrolling on phones, so it's gone.)

**Rows,** following claude.ai/code's design:
- **Assistant text** is shown at full contrast. Everything else is a muted one-line row with a chevron.
- **Consecutive tool calls fold** into one summary row, e.g. "Ran 3 commands (1 failed), edited 2 files".
- **A finished turn folds** to "Worked for 2m 13s". Failures stay visible.
- **Bash rows** expand to show the `$ command` and its output in a box with its own scroll and a fixed height,
  plus a red Failed badge on a non-zero exit.
- **Edit rows** expand to an inline diff, and a write shows its `+N −M` counts.
- **At the end of each turn,** an "Edited N files" card lists each file with its `+/−` counts.
- **Subagents and plans** open in a side panel.
- **Unknown and MCP tools** show their inputs as key/value pairs, and their output on demand.

**Files panel (the "click the edited markdown file" request):**
- **What opens it:** clicking an edited file row, or any `path:line` in assistant text (linkify paths that exist).
- **The file:** `GET /api/runs/:id/chat/file?path=` returns the current contents from disk, with a 1MB cap
  (`&raw=1` serves an image's bytes). `POST …/chat/paths {paths}` says which paths in the text are files to link.
  - The path must resolve inside the run's cwd or `$HOME`. Use `realpath` so symlinks can't escape.
- **Tabs:** *Diff* (this edit's hunks), *Current* (highlighted, scrolled to the line), and **Preview** for `.md`
  (rendered markdown) and images. claude-code-viewer has no markdown preview, so that is ours to add.
- **Later:** a per-turn "what changed" view from git, with T3's hidden-ref checkpoints (`refs/lofiwave/…`) so
  nothing touches the user's branch.

**Scrolling:**
- **Auto-scroll:** only while the user is within about 150px of the bottom. Re-apply it over a few animation
  frames after markdown renders, as claude-code-viewer does.
- **When the user scrolls up:** show a ↓ "jump to latest" button.
- **After sending:** pin the sent message near the top, as T3 does.
- **Toggling views:** remember each view's scroll position per run.

**Toggle:**
- Extend the existing `ac_term_mode` (`public/app.js:890`) from Simple/Terminal to **Chat / Terminal /
  Simple**, still saved per browser. Default to Chat for interactive Claude runs once it's stable.
- Keep the xterm WebSocket open for about 60s after switching away, so flipping back is instant.
- **A hidden terminal must not send resizes:** `window-size latest` would otherwise let a hidden tab resize the
  pane for everyone.
- On a phone, Chat is the better default.

## Edge cases checklist

Reading:
- [x] Partial last line, a file that shrinks, a file that doesn't exist yet (a new session has no file until the first prompt)
- [x] Rewind/edit branches: render only the active chain
- [x] `/clear` (new file), `/compact` (divider), `--resume` (same file), `--fork-session` (new file)
- [ ] Two live runs on one session id (ideas-fridge §4): writes interleave. Show a warning and use the active
      chain, never file order.
- [x] Parallel tool calls whose results interleave between the assistant's block lines
- [x] Subagents in separate files, both old and new layouts
- [ ] Nested subagents (a subagent's own subagents: untested)
- [x] Huge outputs (tool results above 1MB, base64 images): omit and fetch on demand
- [x] Unknown entry types and tools: a raw row, never a crash
- [x] Interrupted turns, API errors, `turn_duration`, background `<task-notification>`
- [ ] Transcripts of sessions lofiwave didn't start (read-only), and sessions on a remote host (later, fridge §3)

Input:
- [x] Multi-line text, text starting with `/` or `!`
- [ ] Very long pastes, emoji and other non-ASCII (`#` is no longer a special prefix)
- [x] Sending while busy (queued), while waiting (blocked by a dialog), or while the pane is dead
- [x] An unsent draft in the TUI input box
- [x] Image paste timing (wait for `[Image #N]`), files as `@path`, size caps
- [ ] Several images in one message, HEIC conversion
- [x] Interrupt during text
- [ ] Interrupt during a tool
- [ ] Two browsers typing at once (fine, same as tmux), plus one in Terminal and one in Chat

Approvals:
- [x] The web and the TUI both answering (first answer wins; clear the loser)
- [ ] The hook timing out, or the server restarting while a request is held
- [x] The run ending while a request is held
- [ ] Bypass mode (only questions and plans prompt), `acceptEdits`
- [x] Plan mode
- [ ] Prompts not handled through hooks (trust, MCP auth, `/config`): fall back to the terminal banner
- [ ] Permission requests from inside a subagent (no matching row in the main transcript)

Display:
- [x] Untrusted markdown and HTML in transcripts: sanitize; images only from our blob endpoint
- [x] Linkify only paths that exist; file reads restricted to cwd or `$HOME` through `realpath`
- [x] Scroll anchoring with late-rendering markdown, images and syntax highlighting
- [ ] Mobile layout and the composer under the on-screen keyboard

## Codex

lofiwave's Codex support needs fixing before a Codex chat view makes sense. See issues.md #1 and #2 for the
status list. The plan for the view:

- **Reading:** tail `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`. Codex flushes it as each item completes.
  New threads use "paginated" mode, which writes clean `item_completed` lines (user and agent messages,
  reasoning, commands, file changes, image views, web search, compaction, subagents). That maps almost
  one-to-one onto the model above. Older threads have to be rebuilt from `event_msg` plus `response_item` pairs.
- **Not in the rollout:** streaming text, commands still running, and approval or trust prompts. So for Codex,
  `capabilities.approvals = false`, and approvals go through the "terminal needs you" banner, detected from
  `capture-pane`, with key buttons.
- **Input:** tmux paste, the same as for Claude. Pasting an image path into the Codex TUI attaches it (0.162.1).
- **Finding the rollout:** `~/.codex/state_<n>.sqlite`, the `threads` table, opened read-only (built for issues.md
  #1, see `findCodexThread` in `src/agents.ts`). Not `immutable=1`, which skips the WAL and misses the newest
  threads, and not `lsof`: since 0.16x a shared `codex app-server` daemon holds the rollouts, not the TUI.
- **Later, the proper route:** `codex app-server` as a daemon, with the TUI attached through `--remote` and
  lofiwave as a second JSON-RPC client. That gives streaming deltas and structured approval requests from
  the same live thread. Unverified, so it needs a spike. T3's experience: Codex protocol churn breaks clients,
  so pin versions with semver compatibility rules.

## Phases (one PR each)

1. **Read-only chat view for Claude.**
   - Server: the tailer, the Claude adapter, the active-chain projection and the `/chat` WebSocket.
   - Browser: the rendered view with the toggle, tool grouping, diffs, markdown, transcript images, the status
     pill from the pid file, and its own scrolling.
   - Also works for Agents-tab sessions lofiwave didn't start.
   - On its own, this already fixes the scrolling complaint.
2. **Composer:** text through bracketed paste, Stop, queued messages, the unsent-draft check, image and file
   uploads, the `/` list, and the "terminal needs you" banner.
3. **Approvals:** the PermissionRequest hook injected with `--settings`, cards for permissions, questions and
   plans, and the race and cleanup handling.
4. **Files panel:** click an edited file, markdown preview, the diff and current-file tabs, linkified paths,
   and the per-turn "Edited N files" card.
5. **Live polish:** streaming through `MessageDisplay`, usage and context from the statusline, a live todo
   strip, and git checkpoints for per-turn diffs.
6. **Codex:** the issues.md #1 fixes, then a read-only rollout adapter, then the composer, then the
   app-server spike.

## Phase 2 findings (2026-10-11, Claude Code 2.1.296)

Checked against a live TUI in tmux while building the composer:

- **The input box** is the lines between the last two `─` rules on screen, starting with `❯` (or `!` in shell
  mode). When it's empty it shows a **dim** placeholder ("Try …", a suggested next prompt, "Press up to edit
  queued messages"), so `capture-pane -e` is needed to tell a placeholder from a draft.
- **Clearing a draft:** `C-u` deletes only to the start of the current line, and Esc Esc clears the box but
  interrupts a busy turn (and opens the rewind menu on an empty box). The composer repeats
  `C-e C-u Delete BSpace` and re-reads the box until it's empty, which works mid-turn and wherever the cursor is.
- **Queued messages** (sent while busy) land in the transcript as an `attachment` of type `queued_command`, not
  a `user` entry. The adapter shows them as user messages inside the turn that read them.
- **Autocomplete takes the Enter.** A pasted `/clea` runs the highlighted `/clear` (the TUI does that for typed
  text too). A pasted `@path` at the very end opens the file picker and Enter picks a file instead of
  submitting, so file references go on the first line, followed by a newline or a space.
- **Images:** the `[Image #N]` chip shows up within ~100ms of the paste. N keeps counting across messages, so
  the composer waits for the number of chips to go up.
- **Stop:** Escape interrupts the turn, and the TUI then sends any queued message straight away.
- **Status `shell`:** the pid file says `shell` when the turn is over but a background command it started is
  still running. It accepts messages like `idle`.

## Phase 5 findings (2026-10-17, Claude Code 2.1.302)

Checked against a live TUI in tmux, through a lofiwave started on its own port:

- **One settings file for everything:** `data/claude-chat.json` (`src/chat/settings.ts`, was `claude-approvals.json`)
  now carries the PermissionRequest hook, `MessageDisplay` (timeout 2s), `UserPromptSubmit` and `Stop` (10s), and a
  `statusLine`. Runs started with it get `meta.live` next to `meta.approvals`; the capabilities `streaming`, `usage`
  and `checkpoints` follow it.
- **`MessageDisplay`'s `message_id` is not in the transcript.** It's a UUID of its own, not the API's `msg_…` id
  nor an entry's `uuid`. `prompt_id` is, as `promptId` on the prompt's user entries. One "message" is one text
  block. So a stream is matched to the transcript by text: it's done once an assistant item written after the
  stream began starts with what streamed. A 600-word answer arrived as 8 updates over 11s, and the transcript's
  copy replaced it 0.3s after the last one.
- **Deltas aren't always one paragraph:** a delta can carry a paragraph plus the start of the next. They're joined by
  `index`, never split.
- **The statusline JSON has what the footer needs:** `model.display_name`, `context_window.used_percentage` and
  `current_usage`, `cost.total_cost_usd`, and `rate_limits.five_hour` / `seven_day` (`used_percentage`,
  `resets_at` in seconds). A `statusLine` in `--settings` replaces the user's own, so
  `scripts/claude-statusline.ts` posts a copy to lofiwave and then runs the one it replaced (project local,
  project, then user settings) and prints that.
- **Task lists:** 2.1.302 has no TodoWrite. TaskCreate/TaskUpdate keep `~/.claude/tasks/<session>/<id>.json`
  (`subject`, `activeForm`, `status`). The feed reads that folder every 2s, for any session; TodoWrite inputs
  in the transcript are the fallback for older versions. The tools weren't offered to the model in the test
  session, so the strip was checked with task files written by hand.
- **Checkpoints:** `UserPromptSubmit` waits up to 3s for the start snapshot, so it's taken before Claude can change
  anything. A Stop snapshot ends the turn. With no Stop (Esc), the next prompt's start does, and a turn with
  neither has no card yet. Built in a copy of the index (`GIT_INDEX_FILE`): the user's index, branch and stash
  are untouched, and an untracked 6 MB file was left out as designed. The card lists files changed through Bash too
  ("via a command"), and the panel's *Turn diff* is the git diff for that file.
- **Not covered:** a message queued mid-turn. If it fires its own UserPromptSubmit (unchecked), the turn it lands
  in is split in two for git. Checkpoints in a repo the size of a monorepo (the snapshot is serialized per repo and
  capped at 30s per git command, but untested at that size). Usage for sessions lofiwave didn't start (no statusline
  of ours there).

## Phase 4 findings (2026-10-11, Claude Code 2.1.296)

Checked against a live TUI in tmux while building the files panel:

- **Parallel tool results branch off the chain.** With two Edits in one message, the transcript's chain runs
  through the *last* call's result; the first call's result has the first `tool_use` as its parent and nothing
  after it. Walking parents from the newest entry missed it, so the first edit stayed "running" forever (a
  phase 1 bug). `activeChain` now puts a result whose parent is on the chain back right after that parent.
- **Paths in Claude's text** come as inline code (`` `src/x.ts:12` ``), plain text, or markdown links to a
  relative path (`[x.ts](src/x.ts#L12)`). All three are linked, but only after the server says the file exists
  (one batched `POST …/chat/paths` per render), so `and/or` stays plain text.
- **Shortened paths** (`chat.js` for `public/chat.js`, `…/resolve.ts`, a file in another repo the session worked
  in) are resolved from context by `src/chat/resolve.ts`: files whose path ends with what was written, from the
  files the session touched and a `git ls-files` index of the repos it worked in. One match links. Of several,
  the one the session touched links, if only one was; otherwise none. A resolved path is dashed so it reads as a
  guess. ~150–350 ms a render (1–2 s cold when the cwd is a folder of many repos).
- **Edits made through Bash** (`printf >> file`, `sed -i`) leave no `file_change` item, so they don't show in the
  turn's "Edited N files" card. Git checkpoints (phase 5) would catch them.
- **The panel is opened, not inline:** an edit row now opens the panel on its diff instead of expanding in
  place. A diff's new line numbers jump to that line of the file as it is now. When Claude edits the open file
  again, the Current and Preview tabs reload.
- **Markdown preview images:** relative images are served through `…/chat/file?raw=1` (same cwd/`$HOME` rule).
  Remote images are not loaded: the viewer's browser would fetch whatever URL the file names.

## Phase 3 findings (2026-10-11, Claude Code 2.1.296)

Checked against a live TUI in tmux while building the approval cards:

- **The hook settings go in a file,** `data/claude-approvals.json`, passed with `--settings` to interactive claude
  runs (not to runs that bring their own `--settings`). The run id reaches the hook as a header,
  `X-Lofiwave-Run: $AGENT_CONSOLE_RUN_ID`, next to the token, so one file serves every run. The hook's
  `timeout` is 1800s and lofiwave lets go 20s before that.
- **Bun's idle timeout** (10s) would close a held request: the server turns it off for `/api/hooks/permission`.
- **ExitPlanMode needs `updatedInput`.** An `allow` without it (with or without `setMode`) is accepted by the
  hook and then ignored: the plan dialog stays up. With `updatedInput` set to the original input, the plan is
  approved and `setMode` applies. `deny` with a `message` sends Claude back to planning with that feedback.
- **AskUserQuestion with several questions** works with `updatedInput.answers`, one entry per question;
  multiple choices are comma-separated ("Pear, Plum").
- **`deny` with a `message`** reaches Claude as the tool's error text, with nothing marking it as a denial. The
  message starts with "The user denied this from lofiwave", which is how the chat view labels the row "denied"
  instead of "failed". (Claude may treat an odd-looking message as suspicious, so it's phrased as the user's.)
- **`permission_suggestions`** are the TUI's own "Yes, and always …" options (`addRules`, `addDirectories`,
  `setMode`). Sending one back as `updatedPermissions` applies it.
- **The pid file says `waiting`, with `waitingFor: "permission prompt"`,** while the hook is held, for permissions,
  questions and plans alike.
- **Matching a request to its tool call:** the tool_use is in the transcript before the hook fires, but its input's
  keys can be in a different order from the hook's `tool_input`, so they're compared with sorted keys.
- **When the terminal answers first,** the tool_result lands and the card goes within a second. Claude doesn't
  always hang up on the held hook, so lofiwave also watches the pid file (waiting → not waiting) and the
  transcript.

## Spike results (2026-10-11, Claude Code 2.1.296, codex-cli 0.162.1)

Each spike was run against a real TUI in tmux, with a local listener standing in for lofiwave.

1. **Image paste: works with bracketed paste.** `tmux load-buffer` + `paste-buffer -p` with an absolute
   `.png` path gives `[Image #1]` in both the Claude and the Codex TUI. A path with a space works.
   `send-keys -l` with the same path stays plain text. A paste mixing text and a path attaches the image but
   puts the chip before the text.
2. **`--settings` hooks merge.** With a `SessionStart` hook in `--settings`, another in the project's
   `.claude/settings.json` and the user's own global one (lofiwave's session hook), all three fired. Injecting
   hooks doesn't disable lofiwave's existing session hook or anyone else's.
3. **HTTP hooks: no allowlist needed, and the token gets through.**
   - A hook posting to `http://127.0.0.1:<port>` was sent with no `allowedHttpHookUrls` entry. That key is a
     managed-settings restriction: it only blocks URLs when an admin sets it.
   - Header values interpolate `$VAR` only for names in the hook's own `allowedEnvVars`. An unlisted variable
     arrives as an empty string. `$AGENT_CONSOLE_TOKEN` came through, despite the binary having a "credential,
     not interpolated" check.
   - The answer goes in the response body: `{"hookSpecificOutput":{"hookEventName":"PermissionRequest",
     "decision":{"behavior":"allow"}}}` approves the tool, and the TUI shows "Allowed by PermissionRequest
     hook". `{}` means no decision, and the TUI dialog stays up.
   - **The race works both ways.** While the hook is held open, the TUI dialog is already on screen. Answer in
     the terminal first and the late `allow` is dropped (the command never ran). Let the hook answer first and
     the open dialog closes and the tool runs.
   - **AskUserQuestion goes through PermissionRequest too**, with `tool_input.questions`. Answering with
     `updatedInput.answers` worked.
   - The payload has `tool_name`, `tool_input`, `permission_suggestions`, `permission_mode` and `prompt_id`,
     and no `tool_use_id`.
   - ExitPlanMode and `deny` with a `message` weren't tried.
4. **`MessageDisplay` streams by paragraph, and blocks the screen.**
   - One call per paragraph (split at blank lines), ~0.1–1.5s apart. A 900-word answer made 52 calls over
     26s. The payload is `{turn_id, message_id, prompt_id, index, final, delta}`, with `final: true` on the
     last delta of each message.
   - Short answers can arrive as one or two calls right at the end.
   - The transcript gets the assistant message only once it's complete, so live text has to come from this
     hook.
   - **The TUI waits for the hook before drawing each paragraph.** With a 3s hook, the last paragraph showed
     4.6s after the message was already in the transcript. Calls overlap rather than queue.
   - So lofiwave must answer the hook immediately (an HTTP hook to an endpoint that returns `{}` straight
     away, with a short `timeout`) and never do work inline. The binary also suggests the hook can rewrite
     the text it's given, via `displayContent`. Don't return that.
5. **Codex rollout: written item by item, from tmux too.**
   - The file only appears when the first prompt is sent, not when the TUI starts.
   - It's appended as each item completes: the user message (with the pasted image), each assistant message,
     the tool call, its output, then `task_complete`. There's no streaming inside a message.
   - The format has moved since the 0.153 audit:
     - tool calls are `custom_tool_call` / `custom_tool_call_output` response items
     - `item_completed` event_msgs sit alongside them
     - there are new top-level `world_state`, `turn_context` and `token_usage_record` lines
   - The Codex adapter should key off `item_completed` and treat unknown types as raw rows, as the Claude one
     does.

(Phase 5 correction: `message_id` doesn't match anything in the transcript; see "Phase 5 findings".)

**What this changes for phase 2:** nothing in the composer design. Images go in as a bracketed paste of the
path on its own, then the text. **For phase 3:** use an HTTP `PermissionRequest` hook with the token header, and
reply `{}` when lofiwave has nothing to say. **For phase 5:** the `MessageDisplay` endpoint must reply
immediately.
