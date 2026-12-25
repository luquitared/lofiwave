import { Database } from "bun:sqlite";
import { dbPath } from "./config";

export const db = new Database(dbPath, { create: true });
db.exec("PRAGMA journal_mode = WAL;");
db.exec("PRAGMA foreign_keys = ON;");

db.exec(`
CREATE TABLE IF NOT EXISTS process_types (
  id          INTEGER PRIMARY KEY,
  name        TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL DEFAULT '',
  command     TEXT NOT NULL,
  args        TEXT NOT NULL DEFAULT '[]',   -- JSON array, may contain {prompt} and {cwd}
  env         TEXT NOT NULL DEFAULT '{}',   -- JSON object
  detect      TEXT NOT NULL DEFAULT '',     -- regex tested against OS process command lines
  builtin     INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS workflows (
  id            INTEGER PRIMARY KEY,
  name          TEXT NOT NULL UNIQUE,
  type_name     TEXT NOT NULL,
  cwd           TEXT NOT NULL,
  prompt        TEXT NOT NULL DEFAULT '',
  extra_args    TEXT NOT NULL DEFAULT '[]', -- JSON array
  env           TEXT NOT NULL DEFAULT '{}', -- JSON object
  schedule      TEXT NOT NULL DEFAULT '',   -- cron expression or '' for manual only
  enabled       INTEGER NOT NULL DEFAULT 1,
  timeout_sec   INTEGER NOT NULL DEFAULT 0, -- 0 = no timeout
  allow_overlap INTEGER NOT NULL DEFAULT 0,
  next_run_at   INTEGER,
  last_run_at   INTEGER,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS runs (
  id            INTEGER PRIMARY KEY,
  workflow_id   INTEGER REFERENCES workflows(id) ON DELETE SET NULL,
  workflow_name TEXT,
  type_name     TEXT NOT NULL,
  cwd           TEXT NOT NULL,
  command       TEXT NOT NULL,
  args          TEXT NOT NULL DEFAULT '[]', -- JSON array of the final argv (after command)
  prompt        TEXT NOT NULL DEFAULT '',
  env           TEXT NOT NULL DEFAULT '{}',
  trigger       TEXT NOT NULL,              -- manual | schedule | restart | api
  status        TEXT NOT NULL,              -- queued | running | success | failed | killed | timeout | lost | error
  pid           INTEGER,
  started_at    INTEGER NOT NULL,
  ended_at      INTEGER,
  exit_code     INTEGER,
  log_path      TEXT,
  output        TEXT NOT NULL DEFAULT '',   -- tail of the log, filled in when the run ends
  error         TEXT NOT NULL DEFAULT '',
  meta          TEXT NOT NULL DEFAULT '{}'  -- JSON: timeout_sec, orphan, etc.
);
CREATE INDEX IF NOT EXISTS runs_workflow_idx ON runs(workflow_id, started_at DESC);
CREATE INDEX IF NOT EXISTS runs_status_idx ON runs(status);

-- Agent sessions (Claude Code today) reported back by a hook in the child process,
-- so a run can be tied to the transcript on disk and resumed later.
CREATE TABLE IF NOT EXISTS sessions (
  id              INTEGER PRIMARY KEY,
  run_id          INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  session_id      TEXT NOT NULL,
  agent           TEXT NOT NULL DEFAULT 'claude',
  cwd             TEXT NOT NULL DEFAULT '',
  transcript_path TEXT NOT NULL DEFAULT '',
  model           TEXT NOT NULL DEFAULT '',
  source          TEXT NOT NULL DEFAULT '',   -- startup | resume | clear | compact ...
  started_at      INTEGER NOT NULL,
  ended_at        INTEGER,
  end_reason      TEXT NOT NULL DEFAULT '',
  UNIQUE(run_id, session_id)
);
CREATE INDEX IF NOT EXISTS sessions_run_idx ON sessions(run_id, started_at);

-- Messages sent to a run through POST /api/runs/:id/message, so the caller can ask later what became of one (queued,
-- read, answered) and get the reply from the transcript (src/messages.ts). transcript_path and offset: where the
-- session's transcript was, and how long it was, just before the message was typed: the scan for it starts there.
CREATE TABLE IF NOT EXISTS run_messages (
  id              INTEGER PRIMARY KEY,
  run_id          INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  text            TEXT NOT NULL,
  sent_at         INTEGER NOT NULL,
  sent_by         TEXT NOT NULL DEFAULT '',
  delivered       INTEGER,                   -- 1, 0, or NULL (the TUI's input box can't be read)
  queued          INTEGER NOT NULL DEFAULT 0, -- the agent was mid-turn when it was sent
  session_id      TEXT NOT NULL DEFAULT '',
  transcript_path TEXT NOT NULL DEFAULT '',
  offset          INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS run_messages_run_idx ON run_messages(run_id, sent_at);

-- Named API keys for agents and scripts, made and revoked from the UI. Only a hash is kept; the key is shown once.
CREATE TABLE IF NOT EXISTS api_keys (
  id           INTEGER PRIMARY KEY,
  name         TEXT NOT NULL,
  prefix       TEXT NOT NULL,              -- first characters, to tell keys apart in the list
  hash         TEXT NOT NULL UNIQUE,       -- sha256 of the key, hex
  created_by   TEXT NOT NULL DEFAULT '',
  created_at   INTEGER NOT NULL,
  last_used_at INTEGER
);

-- Snapshots of a run's git work tree when a prompt is submitted (start) and when Claude stops (end), kept under
-- refs/lofiwave/run-<run>/<id>: the chat view diffs them to show what each turn changed (src/chat/checkpoints.ts).
CREATE TABLE IF NOT EXISTS checkpoints (
  id          INTEGER PRIMARY KEY,
  run_id      INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  session_id  TEXT NOT NULL DEFAULT '',
  prompt_id   TEXT NOT NULL,
  kind        TEXT NOT NULL,              -- start | end
  root        TEXT NOT NULL,              -- the repo's top folder
  commit_sha  TEXT NOT NULL,
  at          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS checkpoints_run_idx ON checkpoints(run_id, prompt_id);
-- Where runs can execute besides this machine (see src/targets.ts). config is JSON, shaped by kind.
CREATE TABLE IF NOT EXISTS targets (
  id         INTEGER PRIMARY KEY,
  name       TEXT NOT NULL UNIQUE,
  kind       TEXT NOT NULL,                -- e2b
  config     TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
-- Run configs (src/configs.ts): custom instructions, an env of secrets, optional Docker settings; attached to a run
-- or a workflow by name. env is a JSON object (its values are never listed in full); docker is JSON or ''.
CREATE TABLE IF NOT EXISTS configs (
  id           INTEGER PRIMARY KEY,
  name         TEXT NOT NULL UNIQUE,
  description  TEXT NOT NULL DEFAULT '',
  instructions TEXT NOT NULL DEFAULT '',
  env          TEXT NOT NULL DEFAULT '{}',
  docker       TEXT NOT NULL DEFAULT '',
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);
-- Presets (src/presets.ts): named prompts a session starts with, several at once. Built-in ones live in the code; a
-- row with a built-in's name is your version of it.
CREATE TABLE IF NOT EXISTS presets (
  name        TEXT PRIMARY KEY,
  description TEXT NOT NULL DEFAULT '',
  prompt      TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
-- Machine settings changed from the UI or \`lw\` (src/settings.ts), over their env defaults: one value per key.
CREATE TABLE IF NOT EXISTS settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT 0
);
`);

// ---- migrations for columns added after the first release
// An unmerged branch made `settings` with just key and value on machines that ran it.
if (!db.query<{ name: string }, []>("PRAGMA table_info(settings)").all().some((c) => c.name === "updated_at")) db.exec("ALTER TABLE settings ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0");
const typeCols = new Set(db.query<{ name: string }, []>("PRAGMA table_info(process_types)").all().map((c) => c.name));
if (!typeCols.has("kind")) db.exec("ALTER TABLE process_types ADD COLUMN kind TEXT NOT NULL DEFAULT 'app'");
if (!typeCols.has("default_cwd")) db.exec("ALTER TABLE process_types ADD COLUMN default_cwd TEXT NOT NULL DEFAULT ''");
if (!typeCols.has("url")) db.exec("ALTER TABLE process_types ADD COLUMN url TEXT NOT NULL DEFAULT ''"); // where the app's UI is; {host} = the console's own host
if (!typeCols.has("interactive_args")) {
  // Args template used when a run is started with interactive=true (a tmux session that stays open).
  // '' means "same as args". Built-ins get templates that open the agent's own TUI.
  db.exec("ALTER TABLE process_types ADD COLUMN interactive_args TEXT NOT NULL DEFAULT ''");
  db.exec(`UPDATE process_types SET interactive_args = '["{prompt}","--remote-control"]' WHERE name = 'claude' AND builtin = 1`);
  db.exec(`UPDATE process_types SET interactive_args = '["{prompt}"]' WHERE name = 'codex' AND builtin = 1`);
}
if (!typeCols.has("resume_args")) {
  // Args template for reopening a recorded session interactively ({session} = the agent's session id).
  db.exec("ALTER TABLE process_types ADD COLUMN resume_args TEXT NOT NULL DEFAULT ''");
  db.exec(`UPDATE process_types SET resume_args = '["--resume","{session}","--remote-control"]' WHERE name = 'claude' AND builtin = 1`);
  db.exec(`UPDATE process_types SET resume_args = '["resume","{session}"]' WHERE name = 'codex' AND builtin = 1`);
}
const workflowCols = new Set(db.query<{ name: string }, []>("PRAGMA table_info(workflows)").all().map((c) => c.name));
if (!workflowCols.has("target")) db.exec("ALTER TABLE workflows ADD COLUMN target TEXT NOT NULL DEFAULT ''"); // a targets.name; '' = this machine
if (!workflowCols.has("config")) db.exec("ALTER TABLE workflows ADD COLUMN config TEXT NOT NULL DEFAULT ''"); // a configs.name; '' = none
const runCols = new Set(db.query<{ name: string }, []>("PRAGMA table_info(runs)").all().map((c) => c.name));
// Pinned to the top of the Sessions rail. A column, not meta: a live run rewrites its meta from memory.
if (!runCols.has("pinned_at")) db.exec("ALTER TABLE runs ADD COLUMN pinned_at INTEGER");
// sessions.session_id started out UNIQUE; a resumed session legitimately belongs to several runs.
const sessionsUniqueOnIdOnly = db.query<{ name: string; unique: number }, []>("PRAGMA index_list(sessions)").all()
  .some((i) => i.unique === 1 && db.query<{ name: string }, [string]>(`PRAGMA index_info(${i.name})`).all(i.name).map((c) => c.name).join(",") === "session_id");
if (sessionsUniqueOnIdOnly) {
  db.exec(`
    CREATE TABLE sessions_new (
      id INTEGER PRIMARY KEY, run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE, session_id TEXT NOT NULL,
      agent TEXT NOT NULL DEFAULT 'claude', cwd TEXT NOT NULL DEFAULT '', transcript_path TEXT NOT NULL DEFAULT '', model TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT '', started_at INTEGER NOT NULL, ended_at INTEGER, end_reason TEXT NOT NULL DEFAULT '',
      UNIQUE(run_id, session_id)
    );
    INSERT INTO sessions_new SELECT * FROM sessions;
    DROP TABLE sessions;
    ALTER TABLE sessions_new RENAME TO sessions;
    CREATE INDEX IF NOT EXISTS sessions_run_idx ON sessions(run_id, started_at);
  `);
}
// One row per prompt Claude takes in a lofiwave run (UserPromptSubmit), closed by its Stop: what Advanced's team bar
// counts (src/stats.ts). Made after checkpoints existed, so the first time it's filled in from their start/end pairs.
if (!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'turns'").get()) {
  db.exec(`
    CREATE TABLE turns (
      id         INTEGER PRIMARY KEY,
      run_id     INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      session_id TEXT NOT NULL DEFAULT '',
      prompt_id  TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      ended_at   INTEGER,
      UNIQUE(run_id, prompt_id)
    );
    CREATE INDEX turns_started_idx ON turns(started_at);
    INSERT OR IGNORE INTO turns (run_id, session_id, prompt_id, started_at, ended_at)
      SELECT run_id, MIN(session_id), prompt_id, MIN(CASE WHEN kind = 'start' THEN at END), MAX(CASE WHEN kind = 'end' THEN at END)
      FROM checkpoints GROUP BY run_id, prompt_id HAVING MIN(CASE WHEN kind = 'start' THEN at END) IS NOT NULL;
  `);
}
// Who sent each prompt (the signed-in name or API actor, '' when it came from outside lofiwave: an ssh/tmux attach,
// Claude's remote control) and how: chat | terminal | api | ''. Turns from before this have none.
const turnCols = new Set(db.query<{ name: string }, []>("PRAGMA table_info(turns)").all().map((c) => c.name));
if (!turnCols.has("sent_by")) db.exec("ALTER TABLE turns ADD COLUMN sent_by TEXT NOT NULL DEFAULT ''");
if (!turnCols.has("via")) db.exec("ALTER TABLE turns ADD COLUMN via TEXT NOT NULL DEFAULT ''");
if (!turnCols.has("text")) db.exec("ALTER TABLE turns ADD COLUMN text TEXT NOT NULL DEFAULT ''");
db.exec("CREATE INDEX IF NOT EXISTS turns_prompt_idx ON turns(prompt_id)");
// Token usage per API call, read from Claude transcripts and pi sessions (src/tokens.ts): every session on this machine, lofiwave's or
// not, subagents included. prompt_id ties a call to the prompt (turns.prompt_id) and so to who sent it.
db.exec(`
CREATE TABLE IF NOT EXISTS token_calls (
  msg_id      TEXT PRIMARY KEY,
  session_id  TEXT NOT NULL,
  prompt_id   TEXT NOT NULL DEFAULT '',
  cwd         TEXT NOT NULL DEFAULT '',
  model       TEXT NOT NULL DEFAULT '',
  at          INTEGER NOT NULL,
  input       INTEGER NOT NULL DEFAULT 0,
  output      INTEGER NOT NULL DEFAULT 0,
  cache_read  INTEGER NOT NULL DEFAULT 0,
  cache_write INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS token_calls_at_idx ON token_calls(at);
CREATE INDEX IF NOT EXISTS token_calls_prompt_idx ON token_calls(prompt_id);
CREATE INDEX IF NOT EXISTS token_calls_session_idx ON token_calls(session_id);
-- Each session's titles, from its transcript's ai-title and custom-title (/rename) lines.
CREATE TABLE IF NOT EXISTS token_sessions (
  session_id   TEXT PRIMARY KEY,
  ai_title     TEXT NOT NULL DEFAULT '',
  custom_title TEXT NOT NULL DEFAULT ''
);
-- How far each transcript has been read, and the prompt its last line was in (assistant lines don't carry one).
CREATE TABLE IF NOT EXISTS token_files (
  path      TEXT PRIMARY KEY,
  offset    INTEGER NOT NULL DEFAULT 0,
  prompt_id TEXT NOT NULL DEFAULT '',
  cwd       TEXT NOT NULL DEFAULT ''
);
`);
// Which agent made the call, and what it said the call cost (pi does; NULL: not known, as with Claude's transcripts).
const tokenCols = new Set(db.query<{ name: string }, []>("PRAGMA table_info(token_calls)").all().map((c) => c.name));
if (!tokenCols.has("agent")) db.exec("ALTER TABLE token_calls ADD COLUMN agent TEXT NOT NULL DEFAULT 'claude'");
if (!tokenCols.has("cost_usd")) db.exec("ALTER TABLE token_calls ADD COLUMN cost_usd REAL");
db.exec("UPDATE process_types SET kind = 'agent' WHERE builtin = 1 AND kind = 'app'");
// Runs started together for one job (a swarm) share meta.group; GET /api/runs?group= and /api/groups read it.
db.exec("CREATE INDEX IF NOT EXISTS runs_group_idx ON runs(json_extract(meta, '$.group'))");

export const now = () => Date.now();

export type ProcessTypeRow = {
  id: number; name: string; description: string; command: string; args: string; env: string;
  detect: string; builtin: number; kind: string; default_cwd: string; url: string; interactive_args: string; resume_args: string; created_at: number; updated_at: number;
};
export type WorkflowRow = {
  id: number; name: string; type_name: string; cwd: string; prompt: string; extra_args: string; env: string;
  schedule: string; enabled: number; timeout_sec: number; allow_overlap: number; target: string; config: string;
  next_run_at: number | null; last_run_at: number | null; created_at: number; updated_at: number;
};
export type SessionRow = {
  id: number; run_id: number; session_id: string; agent: string; cwd: string; transcript_path: string;
  model: string; source: string; started_at: number; ended_at: number | null; end_reason: string;
};
export type MessageRow = {
  id: number; run_id: number; text: string; sent_at: number; sent_by: string; delivered: number | null; queued: number;
  session_id: string; transcript_path: string; offset: number;
};
export type RunRow = {
  id: number; workflow_id: number | null; workflow_name: string | null; type_name: string; cwd: string;
  command: string; args: string; prompt: string; env: string; trigger: string; status: string; pid: number | null;
  started_at: number; ended_at: number | null; exit_code: number | null; log_path: string | null;
  output: string; error: string; meta: string; pinned_at: number | null;
};

export type TargetRow = { id: number; name: string; kind: string; config: string; created_at: number; updated_at: number };
export type ConfigRow = { id: number; name: string; description: string; instructions: string; env: string; docker: string; created_at: number; updated_at: number };
export type ApiKeyRow = { id: number; name: string; prefix: string; hash: string; created_by: string; created_at: number; last_used_at: number | null };

export const ACTIVE_STATUSES = ["running"];

/** Parse the JSON columns of a row so API consumers get real arrays/objects. */
export function hydrate<T extends Record<string, any>>(row: T): T {
  const out: any = { ...row };
  for (const k of ["args", "interactive_args", "resume_args", "extra_args", "env", "meta", "config"]) {
    if (typeof out[k] === "string") {
      try { out[k] = JSON.parse(out[k]); } catch { /* leave as-is */ }
    }
  }
  for (const k of ["enabled", "allow_overlap", "builtin"]) {
    if (typeof out[k] === "number") out[k] = out[k] === 1;
  }
  return out;
}

const CODEX_DESCRIPTION = "OpenAI Codex CLI. Prompt is passed to `codex exec` (headless) or as the first message (interactive). Headless runs are read-only unless you add e.g. --sandbox workspace-write (or set CODEX_SANDBOX_MODE); --skip-git-repo-check outside a git repo.";
/** codex itself, not the app-server daemon the TUI and the Desktop app start, nor its other helpers. */
const CODEX_DETECT = "(^|/|\\s)codex(?!\\s+(app-server|exec-server|mcp-server|remote-control)\\b)(\\s|$)";

const BUILTIN_TYPES = [
  {
    name: "claude",
    description: "Claude Code. Prompt is passed with -p (headless) or as the first message (interactive); interactive sessions get Remote Control. Permission prompts are on: add e.g. --permission-mode acceptEdits (or --dangerously-skip-permissions) to its args to let it run unattended.",
    command: "claude",
    args: ["-p", "{prompt}"],
    interactive_args: ["{prompt}", "--remote-control"],
    resume_args: ["--resume", "{session}", "--remote-control"],
    env: {},
    detect: "(^|/|\\s)claude(\\s|$)",
  },
  {
    name: "codex",
    description: CODEX_DESCRIPTION,
    command: "codex",
    args: ["exec", "{prompt}"],
    interactive_args: ["{prompt}"],
    resume_args: ["resume", "{session}"],
    env: {},
    detect: CODEX_DETECT,
  },
  {
    name: "pi",
    description: "pi coding agent (pi.dev). Prompt is passed with -p (headless) or as the first message (interactive). Uses pi's default model: scripts/setup-pi-vertex.sh makes that Gemini 4 Neon on Vertex AI; add e.g. --model google-vertex/gemini-4-argon to pick another. Interactive runs get a chat view.",
    command: "pi",
    args: ["-p", "{prompt}"],
    interactive_args: ["{prompt}"],
    resume_args: ["--session", "{session}"],
    env: {},
    detect: "(^|/|\\s)pi(\\s|$)",
  },
];

// Built-in codex rows from before 0.16x: --full-auto is gone from Codex, and the old detect caught its app-server daemon.
db.prepare("UPDATE process_types SET description = ? WHERE name = 'codex' AND builtin = 1 AND description LIKE 'OpenAI Codex CLI (non-interactive)%'").run(CODEX_DESCRIPTION);
db.prepare("UPDATE process_types SET detect = ? WHERE name = 'codex' AND builtin = 1 AND detect = ?").run(CODEX_DETECT, "(^|/|\\s)codex(\\s|$)");

export function seedBuiltinTypes() {
  const insert = db.prepare(
    `INSERT OR IGNORE INTO process_types (name, description, command, args, interactive_args, resume_args, env, detect, builtin, kind, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 'agent', ?, ?)`,
  );
  const t = now();
  for (const b of BUILTIN_TYPES) {
    insert.run(b.name, b.description, b.command, JSON.stringify(b.args), JSON.stringify(b.interactive_args ?? []), JSON.stringify(b.resume_args ?? []), JSON.stringify(b.env), b.detect, t, t);
  }
}
seedBuiltinTypes();
