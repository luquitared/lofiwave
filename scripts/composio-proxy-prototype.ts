// Prototype of lofiwave's /composio proxy (see docs/integrations.md). Not wired into the server.
//
// The composio CLI comes in with a per-run token as its user API key. The proxy answers the identity
// calls itself (so the CLI acts as the run's owner), allows only the endpoints the CLI needs, rewrites
// the user, switches off instant accounts and the remote workbench, and forwards with the real key.
//
// Run:   bun scripts/composio-proxy-prototype.ts /tmp/composio-proxy.jsonl
// Drive: put a placeholder ~/.composio/user_data.json in a scratch HOME
//          {"api_key":"uak_placeholder","base_url":"http://127.0.0.1:47812","org_id":"ok_lofiwave0001"}
//        then: HOME=<scratch> COMPOSIO_ALLOW_INSECURE_HTTP=1 COMPOSIO_USER_API_KEY=uak_run123 \
//              COMPOSIO_BASE_URL=http://127.0.0.1:47812 composio search "list github issues"
//
// Upstream it uses the real user key from ~/.composio/user_data.json, which lands in that account's
// consumer project (a single user). The open question in the doc is switching this to a developer
// project key (x-api-key) with a real user_id per person.
import { appendFileSync, readFileSync } from "fs";

const UP = "https://backend.composio.dev";
const LOG = process.argv[2] ?? "/dev/stdout";
const REAL = JSON.parse(readFileSync(process.env.HOME + "/.composio/user_data.json", "utf8"));
const RUNS: Record<string, string> = { uak_run123: "lofiwave-person-alice" }; // run token -> person's Composio user_id

// Real project context, fetched once with the real key. The CLI never sees it.
const ctx = await (await fetch(UP + "/api/v3.1/org/consumer/project/resolve", {
  method: "POST", headers: { "x-user-api-key": REAL.api_key, "x-org-id": REAL.org_id },
})).json();
const FAKE = { org: "ok_lofiwave0001", project: "pr_lofiwave0001", projectUuid: "00000000-0000-4000-8000-000000000001" };

// Everything the CLI (0.6.2) needs for whoami, connections, search, tools, execute and proxy.
const ALLOW = [
  /^\/api\/v3\.1\/connected_accounts$/,
  /^\/api\/v3\.1\/toolkits$/,
  /^\/api\/v3\.1\/tools(\/[A-Z0-9_]+)?$/,
  /^\/api\/v3\/tools\/[A-Z0-9_]+\/get_latest_version$/,
  /^\/api\/v3\.1\/tool_router\/session$/,
  /^\/api\/v3\.1\/tool_router\/session\/[\w-]+\/(search|execute|proxy_execute)$/,
];
const json = (o: any, status = 200) => Response.json(o, { status });

Bun.serve({ port: 47812, async fetch(req) {
  const u = new URL(req.url);
  const user = RUNS[req.headers.get("x-user-api-key") ?? ""];
  const note = (x: any) => appendFileSync(LOG, JSON.stringify({ m: req.method, p: u.pathname, user, ...x }) + "\n");
  if (!user) { note({ out: 401 }); return json({ error: { message: "unknown run token" } }, 401); }

  // Identity: answered locally. consumer_user_id is what the CLI puts in every session.
  if (u.pathname === "/api/v3.1/org/consumer/project/resolve") {
    note({ out: "stub" });
    return json({
      project_id: FAKE.projectUuid, project_nano_id: FAKE.project, project_name: "lofiwave", org_id: FAKE.org, project_type: "CONSUMER",
      config: { consumer_experience_enabled: true, enhanced_controls: false, enable_instant: false, is2FAEnabled: false, logVisibilitySetting: "show_all",
        tempSignedUrlFileExpiryInSeconds: 3600, maskSecretKeysInConnectedAccounts: true, isComposioLinkEnabledForManagedAuth: true },
      consumer_user_id: user, user_id: FAKE.projectUuid,
    });
  }
  if (u.pathname === "/api/v3.1/org/consumer/config") {
    note({ out: "stub" });
    return json({ org_id: FAKE.org, consumer_experience_enabled: true, enhanced_controls: false });
  }
  if (u.pathname === "/api/v3.1/auth/session/info") { // the real one carries the account email and webhook_secret
    note({ out: "stub" });
    return json({
      project: { name: "lofiwave", id: FAKE.projectUuid, org_id: FAKE.projectUuid, nano_id: FAKE.project, org: { name: "lofiwave", id: FAKE.org, plan: "HOBBY" } },
      org_member: { id: FAKE.projectUuid, email: user + "@lofiwave.invalid", name: user, role: "MEMBER", metadata: {} }, api_key: null,
    });
  }
  if (!ALLOW.some(r => r.test(u.pathname))) { note({ out: 403 }); return json({ error: { message: "blocked by lofiwave" } }, 403); }

  // Rewrite who. With a developer project this becomes the person's own user_id; here it is the consumer user.
  const upUser = ctx.consumer_user_id;
  if (u.searchParams.has("user_ids")) u.searchParams.set("user_ids", upUser);
  let body: string | undefined = req.method === "GET" ? undefined : await req.text();
  let cliSentUser: string | undefined;
  if (u.pathname.endsWith("/tool_router/session") && body) {
    const b = JSON.parse(body);
    cliSentUser = b.user_id;
    b.user_id = upUser;
    delete b.instant;               // no Composio-billed instant accounts
    b.workbench = { enable: false }; // no remote sandbox that can call tools
    body = JSON.stringify(b);
  }
  const h = new Headers({ "content-type": "application/json", "x-user-api-key": REAL.api_key, "x-org-id": ctx.org_id, "x-project-id": ctx.project_nano_id });
  const r = await fetch(UP + u.pathname + u.search, { method: req.method, headers: h, body });
  const t = await r.text();
  note({ out: r.status, cliSentUser, err: r.ok ? undefined : t.slice(0, 300) });
  return new Response(t, { status: r.status, headers: { "content-type": r.headers.get("content-type") ?? "application/json" } });
}});
