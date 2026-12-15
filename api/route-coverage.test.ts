import { expect, test } from "bun:test";

import { readYaml } from "../scripts/validate-api";
import { WORKER_DISMISSALS_PATH } from "../src/hub/worker-dismissals-api";
import * as sessionPaths from "../src/session-contract/paths";
import { classifySessionPath, INTERNAL_SESSION_PATHS } from "../src/session-contract/paths";

type Operation = { operationId: string; domain: "hub" | "workspace"; method: string; path: string; childPath?: string; runtime: string };
type Exclusion = { id: string; scope?: string; path?: string; pathPattern?: string; condition?: string; methods?: string[] };

const root = new URL("../", import.meta.url);

// An exclusion classifies a path explicitly when it names the path or a
// prefix pattern covering it. Conditional entries (unmatched navigation, the
// browser form variants) and the method catch-all describe fallbacks rather
// than routes, so they classify nothing here.
function explicitlyExcludes(exclusion: Exclusion, path: string): boolean {
  if (exclusion.condition !== undefined || exclusion.pathPattern === "*") return false;
  if (exclusion.path === path) return true;
  return exclusion.pathPattern?.endsWith("*") === true && path.startsWith(exclusion.pathPattern.slice(0, -1));
}

test("every workspace child route is an explicit internal exclusion", async () => {
  const [source, sessionsSource, inventory, excluded] = await Promise.all([
    Bun.file(new URL("src/server/routes.ts", root)).text(),
    Bun.file(new URL("src/terminal/sessions-route.ts", root)).text(),
    readYaml<{ operations: Operation[] }>("api/operations.yaml"),
    readYaml<{ exclusions: Exclusion[] }>("api/exclusions.yaml"),
  ]);
  // The workspace API left the public contract at workspace revision 16.
  expect(inventory.operations.filter(item => item.domain === "workspace").map(item => item.operationId)).toEqual([]);
  for (const id of ["workspace-api", "direct-child-api", "workspace-assets", "workspace-manifest", "workspace-debug", "workspace-terminal-cookie-auth", "e2e-reset", "e2e-terminal-token", "e2e-chat", "e2e-personal-state"]) {
    expect(excluded.exclusions.some(item => item.id === id)).toBe(true);
  }
  const candidates = excluded.exclusions.filter(item => item.scope !== "hub");
  // A child route is reachable through the Hub at /s/{workspaceId}<path>.
  // Test helpers exist only on the e2e harness's direct listener, so they
  // classify by their direct path.
  const classified = (path: string) => {
    const template = path.replace(/:([A-Za-z0-9_]+)/g, "{$1}");
    return candidates.some(item => explicitlyExcludes(item, template) || explicitlyExcludes(item, `/s/{workspaceId}${template}`));
  };
  const literalRoutes = [...source.matchAll(/p\("([^"]+)"\)/g)].map(match => match[1]!);
  expect(literalRoutes.length).toBeGreaterThan(0);
  expect(literalRoutes.filter(path => !classified(path))).toEqual([]);
  // Internal Hub-facing routes are keyed by session-contract constants and
  // escape the literal sweep. Each key must be a contract path constant, be
  // classified, and be covered by the contract's list of internal paths.
  const contractPaths = sessionPaths as unknown as Record<string, unknown>;
  const constantRoutes = [...source.matchAll(/p\(([A-Z][A-Z0-9_]*)\)/g)].map(match => match[1]!);
  expect([...constantRoutes].sort()).toEqual([
    "SESSION_ACCOUNTS_CHANGED_PATH",
    "SESSION_ACTIVITY_PATH",
    "SESSION_CONVERSATION_EVENTS_ROUTE",
    "SESSION_DOCUMENT_EVENTS_PATH",
    "SESSION_INVENTORY_EVENTS_PATH",
    "SESSION_NOTIFICATIONS_PATH",
    "SESSION_POLICY_PROOF_PATH",
    "SESSION_RENDER_EVENTS_PATH",
    "SESSION_WORKER_EVIDENCE_ROUTE",
  ]);
  const sample = (route: string) => route.replace(/:[A-Za-z0-9_]+/g, "sample");
  const internal = INTERNAL_SESSION_PATHS.map(item => item.path);
  for (const name of constantRoutes) {
    const route = contractPaths[name];
    expect(typeof route).toBe("string");
    expect(classified(route as string)).toBe(true);
    expect(internal).toContain(sample(route as string));
  }
  // No internal path is registered by literal, where it could drift from
  // the contract.
  expect(literalRoutes.filter(path => internal.includes(sample(path)))).toEqual([]);
  // The fetch fallback dispatches on requestUrl.pathname comparisons rather
  // than p("...") literals. Sweep those too, so a new fallback branch cannot
  // escape both the contract and the exclusion list unnoticed.
  const fallbackPaths = [
    ...[...source.matchAll(/requestUrl\.pathname === "([^"]+)"/g)].map(match => match[1]!),
    ...[...source.matchAll(/requestUrl\.pathname\.startsWith\("([^"]+)"\)/g)].map(match => match[1]!.replace(/\/$/, "")),
  ].filter(path => path.startsWith("/"));
  expect(fallbackPaths.length).toBeGreaterThan(0);
  expect(fallbackPaths.filter(path => !classified(path) && !classified(`${path}/`))).toEqual([]);
  expect(sessionsSource).toContain("SESSION_TERMINAL_SESSIONS_PATH as SESSIONS_PATH");
  expect(sessionPaths.SESSION_TERMINAL_SESSIONS_PATH).toBe("/api/terminal/sessions");
  expect(classified("/api/terminal/sessions")).toBe(true);
  expect(classified("/api/terminal/sessions/{terminalSessionId}")).toBe(true);
  // Every internal path of the session contract — the SSE routes the Hub's
  // live broker subscribes to, the workspace activity stream, and the routes
  // the Hub calls directly — is classified like every other session route.
  expect(internal.length).toBeGreaterThan(0);
  expect(internal.filter(path => !classified(path))).toEqual([]);
  // The browser routes the Hub intercepts stay literal in the route table
  // (the browser reaches them through appUrl literals too). Pin that the
  // contract's classification still matches the registered shapes.
  for (const [method, route, expected] of [
    ["GET", "/api/media", "media"],
    ["GET", "/html-view/*", "html-view"],
    ["POST", "/html-view/*", "html-view-refused"],
    ["GET", "/api/chat/conversations/:conversationId", "conversation-snapshot"],
    ["POST", "/api/chat/conversations/:conversationId/prompts", "policy-action"],
    ["PATCH", "/api/chat/conversations/:conversationId/queue/:messageId", "policy-action"],
    ["POST", "/api/chat/conversations/:conversationId/queue/:messageId/send-now", "policy-action"],
    ["POST", "/api/chat/conversations/:conversationId/queue/:messageId/discard-unconfirmed", "local-discard"],
  ] as const) {
    expect(source).toContain(`p(${JSON.stringify(route)})`);
    expect(classifySessionPath(method, sample(route))).toBe(expected);
  }
});

test("media GET and HEAD are explicit internal exclusions, never public operations", async () => {
  const [source, inventory, excluded, openapi] = await Promise.all([
    Bun.file(new URL("src/server/routes.ts", root)).text(),
    readYaml<{ operations: Operation[] }>("api/operations.yaml"),
    readYaml<{ exclusions: Exclusion[] }>("api/exclusions.yaml"),
    readYaml<{ paths: Record<string, unknown> }>("api/openapi.yaml"),
  ]);
  expect(source).toContain('p("/api/media")');
  for (const [id, path] of [["workspace-media", "/s/{workspaceId}/api/media"], ["direct-child-media", "/api/media"]]) {
    const entry = excluded.exclusions.find(item => item.id === id);
    expect(entry?.path).toBe(path);
    expect(entry?.scope).toBe("workspace");
    expect(entry?.methods).toEqual(["GET", "HEAD"]);
  }
  expect(inventory.operations.filter(item => item.path.endsWith("/api/media"))).toEqual([]);
  expect(Object.keys(openapi.paths).filter(path => path.endsWith("/api/media"))).toEqual([]);
});

test("Hub dispatch families are public or explicitly excluded", async () => {
  const [source, inventory, excluded] = await Promise.all([
    Bun.file(new URL("src/hub/server.ts", root)).text(),
    readYaml<{ operations: Operation[] }>("api/operations.yaml"),
    readYaml<{ exclusions: Exclusion[] }>("api/exclusions.yaml"),
  ]);
  const hub = inventory.operations.filter(item => item.domain === "hub");
  const expected = [
    ["hubGetNotifications", 'pathname === "/api/hub/notifications"'],
    ["hubEnrollNotifications", 'pathname === "/api/hub/notifications"'],
    ["hubRemoveNotifications", 'pathname === "/api/hub/notifications"'],
    ["hubLogin", 'pathname === "/login"'],
    ["hubLogout", 'pathname === "/logout"'],
    ["hubGetState", 'pathname === "/api/hub/state"'],
    ["hubBrowse", 'pathname === "/api/hub/browse"'],
    ["hubCreateFolder", 'pathname === "/api/hub/folders/create"'],
    ["hubRenameFolder", 'pathname === "/api/hub/folders/rename"'],
    ["hubRemoveFolder", 'pathname === "/api/hub/folders/remove"'],
    ["hubCreateWorkspace", 'pathname === "/api/hub/workspaces"'],
    ["hubConfigureWorkspace", 'pathname === "/api/hub/workspaces/configure"'],
    ["hubCreateConfiguredWorkspace", 'pathname === "/api/hub/workspaces/create"'],
    ["hubUpdateWorkspaceDisplayName", "const displayNameUpdate ="],
    ["hubGetWorkspaceDefaults", 'pathname === "/api/hub/settings/workspace-defaults"'],
    ["hubGetPersonalChatPreferences", 'pathname === "/api/hub/settings/chat-preferences"'],
    ["hubUpdatePersonalChatPreferences", 'pathname === "/api/hub/settings/chat-preferences"'],
    ["hubGetReviewComments", 'pathname === "/api/hub/review-comments"'],
    ["hubReplaceReviewComments", 'pathname === "/api/hub/review-comments"'],
    ["hubUpdateWorkspaceDefaults", 'pathname === "/api/hub/settings/workspace-defaults"'],
    ["hubListDeviceSessions", 'pathname === "/api/hub/sessions"'],
    ["hubCreateCloneJob", 'pathname === "/api/hub/clone-jobs"'],
    ["hubStreamCloneJobEvents", "cloneJobEvents"],
    ["hubProbeCloneJobEvents", "cloneJobEvents"],
    ["hubSendCloneJobInput", "cloneJobAction"],
    ["hubCancelCloneJob", "cloneJobAction"],
    ["hubStreamLive", "pathname === LIVE_STREAM_PATH"],
    ["hubUpdateLiveSubscriptions", "LIVE_SUBSCRIPTIONS_PATH.exec(pathname)"],
    // The JSON worktree family dispatches on a shared predicate rather than
    // a path literal, so the marker is that predicate — the one call site,
    // gated behind the Hub session check like every other operation below.
    ["hubListWorktrees", "if (worktreeApi && isWorktreeApiPath(pathname))"],
    ["hubFetchWorktreeRefs", "if (worktreeApi && isWorktreeApiPath(pathname))"],
    ["hubCreateWorktree", "if (worktreeApi && isWorktreeApiPath(pathname))"],
    ["hubOpenWorktree", "if (worktreeApi && isWorktreeApiPath(pathname))"],
    ["hubPreflightDeleteWorktree", "if (worktreeApi && isWorktreeApiPath(pathname))"],
    ["hubDeleteWorktree", "worktreeApi.handle(request, url, { user: session.user })"],
    ["hubRegisterWorktree", "if (worktreeApi && isWorktreeApiPath(pathname))"],
    ["hubForgetWorktree", "if (worktreeApi && isWorktreeApiPath(pathname))"],
    ["hubStartWorkspace", "const action ="],
    ["hubStopWorkspace", "const action ="],
    ["hubForgetWorkspace", "const forget ="],
    ["hubAssignWorkspaceCredentials", "workspaceCredentialAssignments"],
    ["hubRevokeDeviceSession", "const revoke ="],
    ["hubListCredentials", "CREDENTIAL_PATH && request.method === \"GET\""],
    ["hubListCredentialTools", "CREDENTIAL_TOOL_PATH && request.method === \"GET\""],
    ["hubGetCredentialPublicKey", "const publicKey ="],
    ["hubGenerateSshCredential", "const generation ="],
    ["hubImportSshCredential", "const generation ="],
    ["hubGenerateOpenPgpCredential", "const generation ="],
    ["hubImportOpenPgpCredential", "const generation ="],
    ["hubCreateTokenCredential", "`${CREDENTIAL_PATH}/token`"],
    ["hubSetCredentialTool", "const tool ="],
    ["hubTestCredentialTool", "const toolTest ="],
    ["hubUnlockCredential", "const action ="],
    ["hubLockCredential", "const action ="],
    ["hubEnableCredential", "const action ="],
    ["hubDisableCredential", "const action ="],
    ["hubAssignCredential", "const action ="],
    ["hubUnassignCredential", "const action ="],
    ["hubTestCredential", "const action ="],
    ["hubDeleteCredential", "const action ="],
    ["workspaceGetPersonalState", 'suffix === "/api/personal-state"'],
    ["workspacePatchPersonalState", 'suffix === "/api/personal-state"'],
    ["hubGetWorkerDismissals", "suffix === WORKER_DISMISSALS_PATH"],
    ["hubUpdateWorkerDismissal", "suffix === WORKER_DISMISSALS_PATH"],
    ["hubAcknowledgeWorkspaceActivity", 'suffix === "/api/activity-viewed"'],
    // The agent accounts family dispatches on its path prefix to one handler.
    ["hubGetAgentAccounts", "pathname === AGENT_ACCOUNTS_PATH || pathname.startsWith(`${AGENT_ACCOUNTS_PATH}/`)"],
    ["hubConnectAgentAccountKey", "pathname === AGENT_ACCOUNTS_PATH || pathname.startsWith(`${AGENT_ACCOUNTS_PATH}/`)"],
    ["hubStartAgentAccountLogin", "pathname === AGENT_ACCOUNTS_PATH || pathname.startsWith(`${AGENT_ACCOUNTS_PATH}/`)"],
    ["hubSubmitAgentAccountCode", "pathname === AGENT_ACCOUNTS_PATH || pathname.startsWith(`${AGENT_ACCOUNTS_PATH}/`)"],
    ["hubSubmitAgentAccountRedirect", "pathname === AGENT_ACCOUNTS_PATH || pathname.startsWith(`${AGENT_ACCOUNTS_PATH}/`)"],
    ["hubCancelAgentAccountLogin", "pathname === AGENT_ACCOUNTS_PATH || pathname.startsWith(`${AGENT_ACCOUNTS_PATH}/`)"],
    ["hubLogoutAgentAccount", "pathname === AGENT_ACCOUNTS_PATH || pathname.startsWith(`${AGENT_ACCOUNTS_PATH}/`)"],
    ["hubActivateAgentAccountCredential", "pathname === AGENT_ACCOUNTS_PATH || pathname.startsWith(`${AGENT_ACCOUNTS_PATH}/`)"],
  ] as const;
  expect(hub.map(item => item.operationId).sort()).toEqual(expected.map(item => item[0]).sort());
  for (const [, marker] of expected) expect(source).toContain(marker);
  for (const id of ["hub-login-page", "hub-form-login", "hub-cookie-logout", "hub-dashboard", "hub-clone-page", "hub-settings-page", "hub-assets", "hub-manifest", "workspace-navigation"]) {
    expect(excluded.exclusions.some(item => item.id === id)).toBe(true);
  }
  const exactPaths = [...source.matchAll(/pathname === "([^"]+)"/g)].map(match => match[1]!);
  const publicPaths = new Set(hub.map(item => item.path));
  const excludedPaths = new Set(excluded.exclusions.flatMap(item => item.path ? [item.path] : []));
  const matchesExcludedPattern = (path: string) => excluded.exclusions.some(item =>
    item.pathPattern?.endsWith("*") && path.startsWith(item.pathPattern.slice(0, -1)),
  );
  expect(exactPaths.filter(path => !publicPaths.has(path) && !excludedPaths.has(path) && !matchesExcludedPattern(path))).toEqual([]);
  // Under a workspace prefix the Hub dispatches on the suffix the session
  // contract parses off the path. A suffix it answers itself, such as
  // personal state, is a public Hub operation. The rest of the prefix is
  // proxied to the session and classified by the session-route check.
  expect(source).toContain("const sessionMatch = parseSessionPath(pathname);");
  expect(sessionPaths.parseSessionPath("/s/sample/api/personal-state")).toEqual({ workspaceId: "sample", suffix: "/api/personal-state" });
  const hubServedWorkspacePaths = [...source.matchAll(/suffix === "([^"]+)"/g)].map(match => `/s/{workspaceId}${match[1]!}`);
  if (source.includes("suffix === WORKER_DISMISSALS_PATH")) hubServedWorkspacePaths.push(`/s/{workspaceId}${WORKER_DISMISSALS_PATH}`);
  expect(hubServedWorkspacePaths.length).toBeGreaterThan(0);
  expect(hubServedWorkspacePaths.filter(path => !publicPaths.has(path))).toEqual([]);
  expect(hub.filter(item => item.path.startsWith("/s/") && !hubServedWorkspacePaths.includes(item.path)).map(item => item.operationId)).toEqual([]);
  expect(hub.filter(item => item.path.startsWith("/s/") && (item.childPath !== undefined || item.runtime !== "src/hub/server.ts")).map(item => item.operationId)).toEqual([]);
  // Regex dispatch families: every /^\/api\/hub\/.../ route regex in the hub
  // handler, inline or bound to a constant, must match at least one documented hub path (with placeholders
  // substituted), so a new regex family cannot ship undocumented — and every
  // templated inventory path must be reachable through some swept regex.
  const routeRegexes = [
    ...[...source.matchAll(/(\/\^\\\/api\\\/hub\\\/.*?\$\/)\.exec\(/g)].map(match => new RegExp(match[1]!.slice(1, -1))),
    ...[...source.matchAll(/=\s*(\/\^\\\/api\\\/hub\\\/.*?\$\/);/g)].map(match => new RegExp(match[1]!.slice(1, -1))),
    /^\/api\/hub\/credentials\/[^/]+\/public-key$/,
    /^\/api\/hub\/credential-tools\/[^/]+(?:\/test)?$/,
    /^\/api\/hub\/credentials\/[^/]+\/(?:unlock|lock|enable|disable|assign|unassign|test|delete)$/,
    // The agent accounts handler matches attempt actions relative to its prefix.
    /^\/api\/hub\/agent-accounts\/attempts\/[^/]+\/(?:code|redirect|cancel)$/,
  ];
  expect(await Bun.file(new URL("src/hub/agent-account-api.ts", root)).text()).toContain("/^attempts\\/([^/]+)\\/(code|redirect|cancel)$/");
  expect(routeRegexes.length).toBeGreaterThan(0);
  const samplePaths = hub.map(item => item.path.replace(/\{[^}]+\}/g, "sample"));
  for (const regex of routeRegexes) {
    expect(samplePaths.some(path => regex.test(path))).toBe(true);
  }
  const templatedPaths = hub
    .filter(item => item.path.includes("{") && !hubServedWorkspacePaths.includes(item.path))
    .map(item => item.path.replace(/\{[^}]+\}/g, "sample"));
  for (const path of templatedPaths) {
    expect(routeRegexes.some(regex => regex.test(path))).toBe(true);
  }
  // Prefix dispatch guards must stay guards: any pathname.startsWith("...")
  // in the hub handler must be a known non-route guard, a documented path
  // prefix, or an excluded pattern.
  const startsWithPrefixes = [...source.matchAll(/pathname\.startsWith\("([^"]+)"\)/g)].map(match => match[1]!);
  const knownGuards = new Set(["/api/", "/api/hub/"]);
  expect(startsWithPrefixes.filter(prefix =>
    !knownGuards.has(prefix) && !excludedPaths.has(prefix) && !matchesExcludedPattern(prefix),
  )).toEqual([]);
});
