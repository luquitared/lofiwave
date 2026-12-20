# Integrations through a proxied Composio CLI

Status: design plus a working prototype (`scripts/composio-proxy-prototype.ts`), nothing in the server yet.
Measured against Composio CLI 0.6.2 and the Composio docs in November 2026. Tracked as issue #12. To pick this up,
start at **Where we left off** at the end.

Agents in a run should be able to use a person's connected apps (Gmail, GitHub, Slack, ...) as that person, within
limits the person sets, without ever holding a Composio key. The plan: agents use the stock `composio` CLI, which
already covers every toolkit, and lofiwave sits between it and Composio as a reverse proxy.

```
agent ── composio CLI ──▶ lofiwave /composio/* ──▶ backend.composio.dev
         run token          checks the run token        real project key
                            maps run → person → user_id
                            forces user_id and policy
                            logs who called what
```

## What Composio enforces and what it doesn't

- **The API key isn't tied to a user.** A project key can act as any `user_id` in the project. Scoped project
  keys limit endpoints, not users or tools. A user API key (`uak_`, what `composio login` stores) reaches every
  project in the org. Whatever holds a key can be anyone, so keys stay in lofiwave's server and never reach a run.
- **Connected accounts are private to their `user_id` by default.** A session can't use another user's account
  (errors 4306 and 1812). Shared connections exist with an allow/deny list (`allowedUserIds`, `allowAllUsers`,
  deny wins), which fits "share this credential with the team".
- **A session is where usage policy lives.** A session is tied to one `user_id` and can enable or disable
  toolkits and tools, filter by hint (`readOnlyHint`, `createHint`, `updateHint`, `destructiveHint`) and require
  approval (experimental: the call returns `input_required`). Paid plans add firewall hooks before and after each
  call.
- **OAuth scopes are set per auth config.** This is the only limit the app itself enforces. Hints are best-effort,
  so "read-only" should mean a read-only auth config, not just a hint filter.
- **Calling a tool directly** (`/tools/execute/{slug}`) **skips the session policy.** Session MCP headers contain
  the key. Sessions never expire, so they must be deleted.

## What the CLI sends (measured)

A logging pass-through proxy at `COMPOSIO_BASE_URL` recorded these requests from `whoami`, `search`,
`connections list`, `tools list`, `execute` and `proxy`:

| Purpose | Request |
| --- | --- |
| Identity and project | `GET /api/v3.1/auth/session/info`, `GET /api/v3.1/org/consumer/config`, `POST /api/v3.1/org/consumer/project/resolve` |
| Connections | `GET /api/v3.1/connected_accounts?user_ids=&statuses=&toolkit_slugs=&limit=` |
| Catalog | `GET /api/v3.1/toolkits`, `GET /api/v3.1/tools?toolkit_slug=`, `GET /api/v3.1/tools/{slug}`, `GET /api/v3/tools/{slug}/get_latest_version` |
| Open a session | `POST /api/v3.1/tool_router/session` with `{user_id, manage_connections, toolkits?}` |
| Search | `POST /api/v3.1/tool_router/session/{id}/search` |
| Execute a tool | `POST /api/v3.1/tool_router/session/{id}/execute` with `{tool_slug, arguments}` |
| Raw app API (`composio proxy`) | `POST /api/v3.1/tool_router/session/{id}/proxy_execute` with `{toolkit_slug, endpoint, method, body}` |

Every request carries `x-user-api-key`, plus `x-org-id` and `x-project-id` once resolved. That makes the proxy
simpler than expected:

- **Execute and `composio proxy` already go through a session.** The CLI creates it and puts the `user_id` in the
  body, so lofiwave can rewrite that one request: overwrite `user_id` and add the person's toolkit and tool
  filters. Policy then applies to everything executed in that session.
- **`proxy_execute` shows the raw method and endpoint**, so lofiwave can allow only `GET` for a read-only toolkit,
  or block it outright. Otherwise it gets around tool-level rules, limited only by OAuth scopes.
- **`connected_accounts?user_ids=` has the user in the query string.** Overwrite it the same way.

## How a run gets its identity (measured)

- An env key on its own doesn't work. `COMPOSIO_API_KEY` is ignored, and with no login file the CLI says
  "not logged in".
- `COMPOSIO_USER_API_KEY` overrides the stored key, and the proxy receives it as `x-user-api-key`. The CLI still
  needs an org from `~/.composio/user_data.json`; `COMPOSIO_ORG_ID` alone wasn't enough.
- When the key comes from the env, so must `COMPOSIO_BASE_URL`. Otherwise the CLI sends the key to
  `backend.composio.dev`, ignoring the file's `base_url`.
- `COMPOSIO_CUSTOM_HEADERS` didn't reach these requests, so the run token goes in the key header.

So on a box:

1. **Once per box:** `~/.composio/user_data.json` holds a placeholder key, `base_url` pointing at lofiwave and an
   `org_id`. No real Composio key exists on disk for the agent's user.
2. **Per run:** the runner sets `COMPOSIO_USER_API_KEY=<per-run token>` and
   `COMPOSIO_BASE_URL=http://127.0.0.1:<port>/composio`. This is the same per-run token the `lofiwave` CLI would
   use.

## The identity calls (measured)

Before doing anything else, the CLI learns who it is from three calls. By default it runs in Composio's
**consumer** setup: every Composio account gets a personal project (`project_type: "CONSUMER"`) with a single
`consumer_user_id`, and that is the `user_id` the CLI puts in every session. Fields the CLI reads:

| Call | Response fields |
| --- | --- |
| `POST /api/v3.1/org/consumer/project/resolve` | `project_id` (uuid), `project_nano_id` (`pr_…`), `project_name`, `org_id` (`ok_…`), `project_type`, `config` (`consumer_experience_enabled`, `enhanced_controls`, `enable_instant`, `is2FAEnabled`, `logVisibilitySetting`, `tempSignedUrlFileExpiryInSeconds`, `maskSecretKeysInConnectedAccounts`, `isComposioLinkEnabledForManagedAuth`), **`consumer_user_id`**, `user_id` |
| `GET /api/v3.1/org/consumer/config` | `org_id`, `consumer_experience_enabled`, `enhanced_controls` |
| `GET /api/v3.1/auth/session/info` (`whoami`) | `project` (`name`, `id`, `org_id`, `nano_id`, `org {name, id, plan}`, plus webhook fields including `webhook_secret`), `org_member` (`id`, `email`, `name`, `role`), `api_key` |

That gives lofiwave the identity at the source. When lofiwave answers `project/resolve` itself with
`consumer_user_id` set to the run owner's Composio user, the CLI uses that user in every session it opens.
Rewriting the body stays as a backstop. lofiwave should also answer `session/info` itself: the real response
includes the project's `webhook_secret` and the account's email.

A prototype proxy confirmed this. It answered the three calls locally, allowed the other endpoints, and
forwarded with the real key. A run token passed as `COMPOSIO_USER_API_KEY` then:

- made `whoami` report the stubbed person;
- made `connections list`, `search`, `execute` and `proxy` work, every session opening as the stubbed
  `consumer_user_id`. A session body that also had `instant` removed and `workbench: {enable: false}` added was
  accepted with 201;
- got 403 for `composio dev projects list` (`/api/v3.1/org/project/list`, not on the allow list);
- got 401 with an unknown token.

`execute` and `proxy` stopped at "no active connection for github" because the test account has no GitHub
connection. That is Composio's normal answer, so the request got through the proxy.

Two session features the proxy should switch off: **instant accounts** (`instant`, Composio-provided accounts
billed per call) and the **remote workbench** (`workbench`, a Composio sandbox that can run code that calls
tools). Either one would let calls go outside the person's own connections and policy.

## The proxy

`/composio/*` on the lofiwave server:

1. Reads `x-user-api-key` and looks it up as a run token. Unknown or finished runs get 401.
2. Allows only the endpoints in the table above. `dev`, project-admin and other endpoints get 403.
3. Answers the identity calls itself (`auth/session/info`, `org/consumer/*`) with placeholder org and project ids,
   and `consumer_user_id` set to the run owner's Composio user.
4. Rewrites who and what: `user_id` in `tool_router/session` bodies and `user_ids` in `connected_accounts`
   queries become the run owner's Composio user. The person's policy is merged into the session's toolkit and
   tool filters.
5. Checks `proxy_execute` methods and endpoints against the policy.
6. Forwards with the real project key (`x-api-key`) and records `run, person, tool_slug or endpoint, status`
   for an audit list on the Integrations page.
7. When the run ends, deletes every session created during it.

## Per-person policy (Integrations page)

For each connected toolkit, the person picks one:

- **Off.** The toolkit is disabled in the session.
- **Read-only.** A read-only auth config (scopes) where the app offers one, plus disabling create, update and
  destructive hints, plus `proxy_execute` limited to `GET`.
- **Full.**

Then optional extras: tools that need "ask me first" (Composio's approval, shown in the lofiwave UI) and
"share with team" (Composio's shared connection list).

## Open questions

- **Which upstream key the proxy uses.** The prototype forwarded with a user key into the consumer project.
  That only proves the request flow: a consumer project has one user, so everyone would share the same
  connections. Per-person isolation needs a developer project, where each person is a separate `user_id`.
  Its credential is a project key (`x-api-key`), which reaches only that project. The SDK uses a project key
  for the same session, tool and connected-account endpoints, so it should work, but it hasn't been run through
  the proxy yet. If those endpoints turn out to need a user key, that key reaches every project in the org as an
  admin, and each box would need its own Composio org.
- **CLI changes.** 0.6.2 is what's installed here, and `composio upgrade` mentions 0.13.x. Pin the CLI version on
  boxes and run the endpoint capture again before upgrading.
- **`composio link`** (connecting an account from inside a run) wasn't traced. The Integrations page is the
  intended place to connect, so blocking `link` from runs is a fine start.
- **A shared box doesn't stop hostile code.** Agents run as the same Unix user as the server, so they can read its
  environment and SQLite file. Either give each person or team its own box and Composio project, or run the server
  as a separate service user from the agents.

## Where we left off

As of 2026-12-20.

**Done**

- Read Composio's docs for what it enforces (above).
- Traced the endpoints CLI 0.6.2 calls for `whoami`, `connections list`, `tools list`, `search`, `execute` and
  `proxy`, through a pass-through logging proxy.
- Found how a run gets its identity: `COMPOSIO_USER_API_KEY` plus `COMPOSIO_BASE_URL`, and a placeholder
  `~/.composio/user_data.json`.
- Captured the identity calls and found that `consumer_user_id` decides the session user.
- Built `scripts/composio-proxy-prototype.ts`, which answers identity locally, allows only the known endpoints,
  rewrites the user, switches off instant accounts and the workbench, and forwards with the real key. All CLI
  commands above worked through it as a stubbed person. `dev` got 403, and an unknown token got 401.

**Not done**

- The prototype forwards with a *user* key into the *consumer* project. That project has one user, so it proves
  the request flow, not per-person isolation.

**Next steps, in order**

1. **Developer-project key test.** Create a developer project in the Composio dashboard and save its API key to a
   local file (never paste it into a chat or commit it). In the prototype, forward with `x-api-key: <project key>`
   instead of `x-user-api-key` and drop `x-org-id` and `x-project-id`. Set `upUser` to the per-person `user_id`
   instead of `ctx.consumer_user_id`, connect one test account (`composio link` against the real backend, or the
   dashboard) for that `user_id`, and confirm `search`, `execute` and `proxy` succeed for it while another
   `user_id` gets "no active connection".
   - If it works: one developer project per box (or team), project key held by the server.
   - If those endpoints refuse a project key: the proxy needs a user key, which reaches every project in the org.
     Then each box needs its own Composio org. Decide whether that's acceptable before building.
2. **Trace `composio link`** through the logging proxy (it creates a pending connection, so use a throwaway
   toolkit). Decide whether runs may link, or only the Integrations page can.
3. **Upgrade check.** `composio upgrade` points to 0.13.x. Repeat the trace on it, then pin one version for
   boxes.
4. **Build it in the server:** `/composio/*` in `src/server.ts` on per-run tokens (the same tokens the `lofiwave`
   / `lw` CLI uses), env set per run in `src/runner.ts`, the placeholder login file written at install, sessions
   recorded per run and deleted when the run ends, and every call logged as run, person, tool or endpoint, status.
5. **Integrations page:** connect an account (Composio connect link for the person's `user_id`); per toolkit Off,
   Read-only or Full; "ask me first" tools; share with team (Composio shared connections); the audit list.
6. **Policy details to settle:** read-only auth configs for the apps people use most (Gmail, GitHub, Slack,
   Google Drive), and whether `composio proxy` is allowed at all or only `GET` for read-only toolkits.
