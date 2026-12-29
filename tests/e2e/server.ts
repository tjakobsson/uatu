#!/usr/bin/env bun

import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { ChatAdapter } from "../../src/chat/adapter";
import { LruProjectionStore } from "../../src/chat/adapter/conversation-projection";
import { consumeChildPolicyDescriptor } from "../../src/session-contract/bootstrap";
import { createSessionLink } from "../../src/session-contract/link";
import { formatReadyLine, POLICY_BOOTSTRAP_FLAG } from "../../src/session-contract/spawn";
import { mintSessionToken } from "../../src/session-contract/token";
import { MultiAgentChatService, addressableItemIdFields, mapAddressableItemIds, parseQualifiedConversationId, qualifyAgentEvent, qualifyAgentSnapshot, qualifyAgentSummary, qualifyConversationId } from "../../src/chat/agents";
import { LazyChatService, type AgentRuntime } from "../../src/chat/service";
import { createOpenCodeV2Provider } from "../../src/chat/opencode/v2/provider";
import { ListPrices, priceTable } from "../../src/chat/opencode/v2/list-prices";
import { VisualStore } from "../../src/chat/visual-store";
import { CLAUDE_PERMISSION_SCOPE_NOTE } from "../../src/chat/claude/provider";
import { OPENCODE_PERMISSION_SCOPE_NOTE } from "../../src/chat/opencode/v1/provider";
import mermaidAsset from "mermaid/dist/mermaid.min.js" with { type: "file" };
import logoAsset from "../../src/assets/uatu-logo.svg" with { type: "file" };
import icon192Asset from "../../src/assets/icon-192.png" with { type: "file" };
import icon512Asset from "../../src/assets/icon-512.png" with { type: "file" };
import manifestAsset from "../../src/assets/manifest.webmanifest" with { type: "file" };
import hackMonoFontAsset from "../../src/assets/fonts/HackNerdFontMono-Regular.woff2" with { type: "file" };
import hackLicenseAsset from "../../src/assets/fonts/LICENSE-hack.md" with { type: "file" };
import nerdFontsLicenseAsset from "../../src/assets/fonts/LICENSE-nerdfonts.txt" with { type: "file" };
import fontNoticesAsset from "../../src/assets/fonts/NOTICES.md" with { type: "file" };

import index from "../../src/index.html";
import { e2ePort, promoteRootReadme, resetE2EWorkspace, workspaceRoot } from "./config";
import { OPENCODE_AGENT } from "../../src/chat/opencode/descriptor";
import { CLAUDE_CODE_AGENT } from "../../src/chat/claude/descriptor";
import { ANTIGRAVITY_AGENT } from "../../src/chat/antigravity/descriptor";

// Per-process workspace root. Captured once at startup from the lazy
// workspaceRoot() helper (which reads process.env.UATU_E2E_WORKSPACE if
// set, falling back to the default). Per-worker test harnesses inject a
// distinct value via env so each worker's server lives in its own dir.
const E2E_WORKSPACE_ROOT = workspaceRoot();
const E2E_PORT = e2ePort();
// The harness serves at "/" for the worker fixture (tests/e2e/fixtures.ts).
// As a hub child (tests/e2e/hub-server.ts) it serves under the hub-shaped
// prefix the hub assigned — `/s/<id>/` — relocating its routes and the SPA
// shell exactly as `uatu serve --base-path` does, and it does NOT mount the
// brokered live stream: that is the hub's, and the hub subscribes to this
// process's child routes through it. Unset, nothing below changes.
const E2E_BASE_PATH = normalizeBasePath(process.env.UATU_E2E_BASE_PATH ?? "/");
const E2E_HUB_CHILD = E2E_BASE_PATH !== "/";
const privateBootstrap = Bun.argv.includes(POLICY_BOOTSTRAP_FLAG);
const childPolicy = privateBootstrap ? await consumeChildPolicyDescriptor() : null;
import { __resetDocumentDiffCachesForTests } from "../../src/document/diff";
import { safeGit } from "../../src/document/git-base-ref";
import { normalizeBasePath, stripBasePath } from "../../src/shared/base-path";
import { createNavigationFetchHandler, INTERNAL_SHELL_PATH, spaShellResponse } from "../../src/server/navigation";
import { resolveWatchRoots, type WatchEntry } from "../../src/server/roots";
import { createWatchSession } from "../../src/server/watch-session";
import { startMediaHttpBoundary, type MediaHttpBoundary } from "../../src/server/media-http-boundary";
import { classifyFile } from "../../src/document/classify";
import { collectRepositorySnapshots } from "../../src/document/git-data";
import { GitHubApi } from "../../src/github/api";
import { FakeGithubService } from "../../src/github/fake";
import { GhGithubService } from "../../src/github/gh-service";
import { clearPullRequestBases, onPullRequestBaseChange } from "../../src/document/pull-request-base";
import { GITHUB_FAKE_ENV, GITHUB_FAKE_SCENARIO_ENV, type GithubService } from "../../src/github/service";
import { FakeGitHub } from "../fixtures/github-fake";
import {
  buildFetchFallback,
  buildRoutes,
  SERVE_IDLE_TIMEOUT_SECONDS,
} from "../../src/server/routes";
import { createHtmlViewTokenTable } from "../../src/server/html-view-tokens";
import { terminalBackendAvailable } from "../../src/terminal/backend";
import { createTerminalServer } from "../../src/terminal/server";
import { LiveBroker, type LiveSessionChange, type LiveUpstreamSource } from "../../src/hub/live-broker";
import { LiveEndpoint } from "../../src/hub/live-endpoint";
import { LIVE_STREAM_PATH } from "../../src/shared/live-protocol";
import { FakeE2EChatService, type ReversibleFileFixture, type UsageReadOutcome } from "./chat-service";
import { invokeUatuTool } from "../../src/chat/uatu-tools/registry";
import { RenderRequests } from "../../src/chat/uatu-tools/render-requests";
import { createRenderToolGroup } from "../../src/chat/uatu-tools/render-tools";
import { resolveRenderPath } from "../../src/server/render-paths";
import { startOpenCodeV2Fake } from "./opencode-v2-fake";
import { e2eTerminalShell } from "./terminal-shell";
import type { ChatAgentDescriptor, ChatCapability, ChatCommand, ChatEvent, ChatModel, ConversationConfiguration, ConversationItem, ConversationSnapshot, ConversationStatus, ConversationSummary, AgentUsageReport } from "../../src/chat/types";

// One-shot hold on GET /api/terminal/sessions, armed by tests that need an
// inventory read to complete at a moment they choose (after a pagehide, or
// out of order with a later read: the switcher's stale-render guard). It has
// to live server-side: uatu registers a pass-through service worker, and
// Playwright's page.route never sees fetches a service worker mediates. The
// handler computes its response BEFORE the hold so the held response
// reflects the state at request time — that staleness is the point. The test
// releases it (`{ release: true }`); `pending` stays true until the held
// response is delivered, so a test can poll for delivery instead of sleeping.
let terminalSessionsDelay: { armed: boolean; pending: boolean; released: Promise<void>; release: () => void } | null = null;

// Standing artificial latency for processing a terminal socket's CLOSE, armed
// by tests that need a departing holder to release its PTY late — the
// window a page navigating away leaves behind while its replacement is
// already attaching. Every close is held by `ms` while armed; a reset
// disarms it. Server-side for the same reason as the read delay above, and
// because the departing socket belongs to a page that no longer runs. A GET
// reports how many held closes the server has yet to process, so a test can
// wait for the departing holder's release instead of sleeping past it.
// `{ hold: true }` instead holds every close until the test posts
// `{ release: true }`, for a test that must observe the window while it is
// open rather than race a timer to it.
let terminalCloseDelayMs = 0;
let terminalCloseHold: { released: Promise<void>; release: () => void } | null = null;
let terminalClosesHeld = 0;

let activeFilePath: string | null = null;
let activeRespectGitignore = true;
let activeFollow = true;
let discoveryGate: ReturnType<typeof Promise.withResolvers<void>> | null = null;
let repositoryGate: ReturnType<typeof Promise.withResolvers<void>> | null = null;
let nativeWatch = false;
let failDiscovery = false;
let activeWorkspaceRoot = E2E_WORKSPACE_ROOT;
let activeEntries: WatchEntry[] = [];
// The second watched repository a reset's `secondRepository` asked for.
let secondRepositoryRoot: string | null = null;
let personalState: Record<string, unknown> = { version: 1 };
const fakeChatAgent = new FakeE2EChatService({
  agentName: process.env.UATU_E2E_PRIMARY_AGENT_NAME ?? undefined,
  // The OpenCode-shaped primary fixture carries OpenCode's own verified
  // persistent-approval sentence, imported so the e2e assertions prove the
  // real descriptor text.
  permissionScopeNote: OPENCODE_PERMISSION_SCOPE_NOTE,
  restoreFile: async (relativePath, contents) => {
    const target = path.resolve(activeWorkspaceRoot, relativePath);
    const relative = path.relative(activeWorkspaceRoot, target);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("invalid reversible file path");
    if (contents === null) {
      await fs.rm(target, { force: true });
      return;
    }
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, contents, "utf8");
  },
});
// A second stub agent, offered only when a spec opts in: most chat specs
// exercise single-agent behavior (creation without a choice), and the agent
// set is fixed per router — so the harness swaps routers behind a delegating
// proxy instead of mutating one.
const fakeSecondAgent = new FakeE2EChatService({
  restoreFile: async () => undefined,
  agentName: "Claude Code",
  agentId: "claude-fixture",
  // Claude Code's own persistent-approval sentence and its typed-id
  // capability, as the real descriptor declares them (chat/claude/provider).
  permissionScopeNote: CLAUDE_PERMISSION_SCOPE_NOTE,
  // `send-now` without `steering`, as Claude Code declares them
  // (opencode-v2-steering D2): Send now dispatches a dormant queue's message.
  extraCapabilities: ["custom-model-id", "background-tasks", "scheduled-wakeups", "usage", "send-now"],
});
// A third stub agent shaped like Antigravity: its own declaration (no
// questions, subagents or rename; immediate steering, not steering), and a
// login `agy` owns, which the Hub does not manage.
const fakeAntigravityAgent = new FakeE2EChatService({
  restoreFile: async () => undefined,
  agentName: ANTIGRAVITY_AGENT.name,
  agentId: "antigravity-fixture",
  loginCommand: ANTIGRAVITY_AGENT.login.command,
  capabilities: ["models", "variants", "modes", "commands", "permissions", "context", "immediate-steering", "send-now", "attachments"],
});
// Every fake agent, in the order a spec enables them (`{ action: "agents",
// count }` offers the first `count`). Each is registered under its shared
// descriptor; the descriptor's id is what the control body's `agent` field
// and the wire's `<agentId>:<providerId>` qualifier name. The first is the
// default target of every control.
const E2E_FAKE_AGENTS: readonly { descriptor: ChatAgentDescriptor; service: FakeE2EChatService }[] = [
  { descriptor: OPENCODE_AGENT, service: fakeChatAgent },
  // `claude-fixture` internally, but registered as Claude Code.
  { descriptor: CLAUDE_CODE_AGENT, service: fakeSecondAgent },
  // `antigravity-fixture` internally, registered as Antigravity.
  { descriptor: ANTIGRAVITY_AGENT, service: fakeAntigravityAgent },
];
const E2E_FAKES_BY_ID = new Map(E2E_FAKE_AGENTS.map(fake => [fake.descriptor.id, fake]));
const E2E_DEFAULT_AGENT_ID = E2E_FAKE_AGENTS[0]!.descriptor.id;
// The registered agent a qualified id names, or undefined for a bare id or
// one whose qualifier is not registered (which the control boundary rejects).
function qualifyingAgent(value: string): string | undefined {
  const agentId = parseQualifiedConversationId(value)?.agentId;
  return agentId !== undefined && E2E_FAKES_BY_ID.has(agentId) ? agentId : undefined;
}
// A registered agent prefix with no provider id after it (`opencode:`) is
// malformed, never a raw provider id.
function hasEmptyReservedQualifier(value: string): boolean {
  const colon = value.indexOf(":");
  return colon >= 0 && E2E_FAKES_BY_ID.has(value.slice(0, colon)) && !parseQualifiedConversationId(value);
}
function stripAgentQualifier(value: string): string {
  return qualifyingAgent(value) === undefined ? value : parseQualifiedConversationId(value)!.conversationId;
}

// The fake owns attachment persistence (its prompt path validates ids
// against its own store), so the routers delegate rather than keeping a
// second store the fake would never see.
const fakeAttachmentStore = {
  directory: E2E_WORKSPACE_ROOT,
  async save(bytes: Uint8Array) {
    const saved = await fakeChatAgent.saveAttachment(bytes);
    const stored = await fakeChatAgent.resolveAttachment(saved.id);
    if (!stored) throw new Error("e2e attachment store lost a just-saved attachment");
    return stored;
  },
  resolve: (id: string) => fakeChatAgent.resolveAttachment(id),
};
// Keep capture state in the test fixture, never the operator's real Uatu state.
// All routers represent the same workspace and share its reader and snapshots.
// The state lives as long as this process: fake conversation ids restart with
// every process, so a run that reused an earlier run's records would reach
// captures it never made. It outlives `/__e2e/reset`, which keeps the store
// and its in-memory admissions; shutdown removes it. The store creates the
// directory on its first capture, so a process that fails to start leaves none.
const visualStateRoot = path.join(os.tmpdir(), `uatu-e2e-chat-visual-state-${crypto.randomUUID()}`);
const fakeVisualStore = new VisualStore(E2E_WORKSPACE_ROOT, visualStateRoot);

// fakeRouters[n - 1] offers the first n fakes.
const fakeRouters = E2E_FAKE_AGENTS.map((_, index) => new MultiAgentChatService({
  workspacePath: E2E_WORKSPACE_ROOT,
  agents: E2E_FAKE_AGENTS.slice(0, index + 1),
  attachmentStore: fakeAttachmentStore,
  visualStore: fakeVisualStore,
}));
const singleAgentRouter = fakeRouters[0]!;
// The real 2.x stack (opencode-v2-steering D13): the real ChatAdapter and
// OpenCodeV2Provider over a scripted fake OpenCode 2.0.28 server, selected
// with `{ action: "agents", stack: "opencode-v2" }` and driven with
// `{ action: "opencode", op }`. Built on first selection and retired on
// reset, so every test starts with a fresh adapter over an empty server.
const openCodeV2Fake = startOpenCodeV2Fake({ directory: E2E_WORKSPACE_ROOT });
// A fake list-price catalog, never the network: only OpenAI's "Subscription
// Fixture" has a price, so a zero-cost step on it is priced and any other
// stays unpriced. (Only the openai provider is ever list-priced.)
const openCodeV2ListPrices = new ListPrices(async () => ({ table: priceTable({ openai: { id: "openai", models: { subscription: { id: "Subscription Fixture", cost: { text: { input: { price: 2 }, output: { price: 10 } } } } } } }) }));
openCodeV2ListPrices.warm();
let openCodeV2Router: MultiAgentChatService | null = null;
// The current OpenCode 2.x adapter's projections, for the resync and state controls.
let openCodeV2Projections: LruProjectionStore | null = null;
function openCodeV2Stack(backgroundPreview = true): MultiAgentChatService {
  if (openCodeV2Router) return openCodeV2Router;
  const ready = { state: "ready" as const, version: "2.0.28" };
  const runtime: AgentRuntime = {
    status: async () => ready,
    ensure: async () => ready,
    restart: async () => ready,
    dispose: async () => undefined,
    createProvider: () => {
      const provider = createOpenCodeV2Provider({ endpoint: openCodeV2Fake.url, password: openCodeV2Fake.password, directory: E2E_WORKSPACE_ROOT, listPrices: openCodeV2ListPrices });
      // Only the negative capability test hides the production declarations.
      if (!backgroundPreview) {
        const describe = provider.describe.bind(provider);
        provider.describe = () => ({ ...describe(), capabilities: describe().capabilities.filter(capability => capability !== "background-tasks" && capability !== "background-blocking-work") });
      }
      return provider;
    },
  };
  const service = new LazyChatService({
    workspacePath: E2E_WORKSPACE_ROOT,
    agentName: "OpenCode",
    runtime,
    attachmentStore: fakeAttachmentStore,
    // A short settlement wait, so a withdrawal the fake never settles
    // decides from the inbox list within a test's patience.
    createAdapter: options => new ChatAdapter({ ...options, steerWithdrawTimeoutMs: 1_500, projectionStore: openCodeV2Projections = new LruProjectionStore() }),
  });
  openCodeV2Router = new MultiAgentChatService({
    workspacePath: E2E_WORKSPACE_ROOT,
    agents: [{ descriptor: OPENCODE_AGENT, service }],
    attachmentStore: fakeAttachmentStore,
    visualStore: fakeVisualStore,
  });
  return openCodeV2Router;
}
let activeChatRouter: MultiAgentChatService = singleAgentRouter;
const chatService = new Proxy({} as MultiAgentChatService, {
  get(_target, property) {
    const value = (activeChatRouter as unknown as Record<string | symbol, unknown>)[property];
    return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(activeChatRouter) : value;
  },
});
const terminalEnabled = await terminalBackendAvailable();
// Minted through the session contract, as cli.ts does, but once per watch
// session rather than once per process: a `/__e2e/reset` replaces the watch
// session and tests rely on that rotating the workspace credential. The token
// and its session are published together, only once creation has succeeded.
const initialSession = await createSession({ resetWorkspace: process.env.UATU_E2E_PRESERVE_WORKSPACE !== "1" });
let watchSession = initialSession.session;
let sessionToken = initialSession.token;
// As src/cli.ts does: a new pull request base collects Git data again.
onPullRequestBaseChange(() => watchSession.requestRepositoryCollection());

// The brokered live stream, exactly as a hub would mount it, over this one
// workspace: the SPA opens only /api/hub/live, so the harness brokers its
// own child routes back to itself (a loopback fetch carrying the workspace
// credential the chat routes check). No hub auth here — one fixed identity;
// `ws` may be absent or anything, and names this workspace.
const E2E_WORKSPACE_ID = "e2e";
const E2E_LIVE_PRINCIPAL = { user: "e2e", sessionId: "e2e-session" };
// A reset stops the watch session before the next one exists. Stopping ends
// the broker's upstreams, and the broker retries within ~100 ms, which,
// unguarded, lands on the STOPPED session: it still answers with a snapshot
// of the old tree and never broadcasts again, so the next test's page sees
// the previous test's files. (A real child that stops is gone; only this
// in-process swap can answer from a dead session.) Upstream opens therefore
// wait for the swap to finish.
let liveUpstreamsReady: Promise<void> = Promise.resolve();
let liveSessionRunning = true;
const liveSessionListeners = new Set<(change: LiveSessionChange) => void>();
function setLiveSessionRunning(running: boolean): void {
  liveSessionRunning = running;
  for (const listener of liveSessionListeners) listener({ workspaceId: E2E_WORKSPACE_ID, running });
}
function holdLiveUpstreams(): () => void {
  let release!: () => void;
  liveUpstreamsReady = new Promise<void>(resolve => {
    release = resolve;
  });
  // A reset that throws midway must not wedge every later stream.
  const safety = setTimeout(release, 30_000);
  return () => {
    clearTimeout(safety);
    release();
  };
}
const liveUpstreamSource: LiveUpstreamSource = {
  isRunning: () => liveSessionRunning,
  workspaceIds: () => [E2E_WORKSPACE_ID],
  onSessionChange(listener) {
    liveSessionListeners.add(listener);
    return () => { liveSessionListeners.delete(listener); };
  },
  async open({ path: childPath, signal }) {
    await liveUpstreamsReady;
    // Addressed and shaped by a session link, as the hub's upstream source
    // does, so the E2E live tests also cover the link's token and headers.
    // Built per open from the current token, which a reset rotates.
    const link = createSessionLink({
      workspaceId: E2E_WORKSPACE_ID,
      instanceId: E2E_WORKSPACE_ID,
      basePath: E2E_BASE_PATH,
      endpoint: { hostname: "127.0.0.1", port: server.port! },
      token: sessionToken,
    });
    return fetch(link.url(childPath), { headers: link.requestHeaders(), signal });
  },
};
const liveBroker = new LiveBroker(liveUpstreamSource, {
  // A reset replaces the watch session under the broker's upstreams; the
  // in-process child answers instantly, so recovery can be quick.
  retryMinMs: 100,
});
const liveEndpoint = new LiveEndpoint({
  broker: liveBroker,
  resolveWorkspace: requested => requested ?? E2E_WORKSPACE_ID,
});
// A deterministic shell, never the developer's own (see terminal-shell.ts).
const terminalServer = terminalEnabled
  ? createTerminalServer({ cwd: activeWorkspaceRoot, ...e2eTerminalShell() })
  : null;

async function handleE2EReset(request: Request): Promise<Response> {
  let body: {
    file?: string;
    extras?: Record<string, string>;
    // Binary files (images), base64-encoded, written with `extras`.
    binaryExtras?: Record<string, string>;
    dirty?: Record<string, string>;
    git?: boolean;
    nonGit?: boolean;
    uatuConfig?: unknown;
    respectGitignore?: boolean;
    follow?: boolean;
    holdDiscovery?: boolean;
    holdRepositories?: boolean;
    releaseDiscovery?: boolean;
    releaseRepositories?: boolean;
    nativeWatch?: boolean;
    failDiscovery?: boolean;
    // Serve /api/github/* from a fresh in-memory fake (src/github/fake.ts),
    // `true` or a scenario name. `"transport"` instead runs the real service
    // (src/github/gh-service.ts) over the transport-level fake
    // (tests/fixtures/github-fake.ts, fixture acme/widgets) with `origin` at
    // github.com/acme/widgets; it needs `git: true`. Absent: GitHub is
    // off (availability and summary say so, every other GitHub route answers
    // 404), so suites that don't ask see no pull request surfaces.
    github?: boolean | string;
    // With `github: "transport"`: the session's UATU_GITHUB mode (default
    // `full`); `read` is a read-only session.
    githubMode?: "read" | "full";
    // With the in-memory fake: also offer its generated large pull request
    // (#650, src/github/fake-large.ts).
    githubLarge?: boolean;
    // A second watched root beside the workspace: a separate Git repository
    // named `docs-site` (in the OS temp directory), so the session has two
    // repositories. Needs `git: true`. `"github"` also gives it `origin` at
    // github.com/acme/docs, which the transport fake answers with the same
    // pull requests as acme/widgets (with `github: "transport"`).
    secondRepository?: boolean | "github";
    // Sort docs-site before the workspace instead of after it.
    secondRepositoryFirst?: boolean;
  } = {};
  try {
    const text = await request.text();
    if (text.length > 0) {
      body = JSON.parse(text) as typeof body;
    }
  } catch {
    body = {};
  }

  if (body.releaseDiscovery || body.releaseRepositories) {
    if (body.releaseDiscovery) { discoveryGate?.resolve(); discoveryGate = null; failDiscovery = false; }
    if (body.releaseRepositories) { repositoryGate?.resolve(); repositoryGate = null; }
    return Response.json({ ok: true });
  }
  discoveryGate?.resolve(); repositoryGate?.resolve();
  discoveryGate = body.holdDiscovery ? Promise.withResolvers<void>() : null;
  repositoryGate = body.holdRepositories ? Promise.withResolvers<void>() : null;
  nativeWatch = body.nativeWatch ?? false;
  failDiscovery = body.failDiscovery ?? false;

  // A reset replaces the child in place. Tell the broker just as a real
  // session restart would, so no lingering upstream serves the previous tree
  // or keeps listening to the previous agent router.
  const releaseLiveUpstreams = holdLiveUpstreams();
  setLiveSessionRunning(false);
  terminalSessionsDelay?.release();
  terminalSessionsDelay = null;
  terminalCloseDelayMs = 0;
  terminalCloseHold?.release();
  terminalCloseHold = null;
  for (const fake of E2E_FAKE_AGENTS) fake.service.reset();
  activeChatRouter = singleAgentRouter;
  const retiringOpenCodeV2 = openCodeV2Router;
  openCodeV2Router = null;
  openCodeV2Projections = null;
  await retiringOpenCodeV2?.dispose().catch(() => undefined);
  openCodeV2Fake.reset();

  // Kill every PTY session so tests are hermetic: with persistent sessions
  // and the session picker, a shell leaked from a previous test would
  // otherwise surface in the next test's pane-spawn flow.
  if (terminalServer) {
    try {
      terminalServer.disposeAll();
    } catch {
      // Best-effort — a dead backend must not fail the reset.
    }
  }

  await watchSession.stop();
  activeFilePath = typeof body.file === "string" ? body.file : null;
  activeRespectGitignore =
    typeof body.respectGitignore === "boolean" ? body.respectGitignore : true;
  activeFollow = typeof body.follow === "boolean" ? body.follow : true;
  personalState = { version: 1 };
  clearPullRequestBases();
  e2eGithubTransport = null;
  e2eGithubBare = null;
  await Promise.all(e2eGithubRemotes.splice(0).map(remote => fs.rm(remote, { recursive: true, force: true })));
  e2eGithub = body.github && body.github !== "transport" ? new FakeGithubService({ scenario: typeof body.github === "string" ? body.github : undefined, largePullRequest: body.githubLarge === true }) : environmentGithub();

  if (secondRepositoryRoot) await fs.rm(path.dirname(secondRepositoryRoot), { recursive: true, force: true });
  secondRepositoryRoot = null;
  const previousWorkspaceRoot = activeWorkspaceRoot;
  activeWorkspaceRoot = E2E_WORKSPACE_ROOT;
  await resetE2EWorkspace();
  // Two repositories: put both under the same temp directory so their
  // path order depends only on the chosen prefixes, not the host paths.
  if (body.nonGit || (body.git && body.secondRepository)) {
    activeWorkspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), body.secondRepository ? "uatu-e2e-primary-" : "uatu-e2e-non-git-"));
    await fs.cp(E2E_WORKSPACE_ROOT, activeWorkspaceRoot, { recursive: true });
    // The copy stamps every file "now", losing the README's lead.
    await promoteRootReadme(activeWorkspaceRoot);
  }
  if (previousWorkspaceRoot !== E2E_WORKSPACE_ROOT) {
    await fs.rm(previousWorkspaceRoot, { recursive: true, force: true });
  }
  const writeSeed = async (relativePath: string, contents: string | Buffer) => {
    const target = path.join(activeWorkspaceRoot, relativePath);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, contents);
  };
  if (body.extras) {
    for (const [relativePath, contents] of Object.entries(body.extras)) await writeSeed(relativePath, contents);
    // A seeded root README must stay the default selection; the write above
    // just reset the mtime the workspace reset gave it.
    if (Object.hasOwn(body.extras, "README.md")) await promoteRootReadme(activeWorkspaceRoot);
  }
  if (body.binaryExtras) {
    for (const [relativePath, base64] of Object.entries(body.binaryExtras)) await writeSeed(relativePath, Buffer.from(base64, "base64"));
  }
  if (body.uatuConfig) {
    await fs.writeFile(
      path.join(activeWorkspaceRoot, ".uatu.json"),
      JSON.stringify(body.uatuConfig),
      "utf8",
    );
  }
  if (discoveryGate || failDiscovery) await fs.writeFile(path.join(activeWorkspaceRoot, "indexing-gate.unknown"), "Waiting for discovery\n");
  if (body.git) {
    await initE2EGitRepository();
  }
  if (body.git && body.secondRepository) secondRepositoryRoot = await initSecondRepository(body.secondRepositoryFirst);
  if (secondRepositoryRoot && body.secondRepository === "github") await safeGit(secondRepositoryRoot, ["remote", "add", "origin", "git@github.com:acme/docs.git"]);
  if (body.github === "transport") {
    await safeGit(activeWorkspaceRoot, ["remote", "add", "origin", "git@github.com:acme/widgets.git"]);
    e2eGithubTransport = new FakeGitHub({ siblings: body.secondRepository === "github" ? ["docs"] : [] });
    e2eGithub = new GhGithubService({
      api: new GitHubApi(e2eGithubTransport),
      mode: body.githubMode ?? "full",
      repositoryRoot: id => watchSession.getRepositories()?.find(repository => repository.id === id)?.rootPath ?? null,
      // Hermetic: no global or system Git config takes part in a fetch, which
      // `/__e2e/github` points at a local bare remote (never github.com).
      gitEnv: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
      log: () => undefined,
    });
  }
  if (body.dirty) {
    for (const [relativePath, contents] of Object.entries(body.dirty)) {
      const target = path.join(activeWorkspaceRoot, relativePath);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, contents, "utf8");
    }
  }

  // A new session in production is a new process with empty diff caches. This
  // process outlives resets, so forget what the last workspace answered: a
  // "no repository" for the root, cached for 30 s, would otherwise hide the
  // Git repository a `git: true` reset just made.
  __resetDocumentDiffCachesForTests();
  ({ session: watchSession, token: sessionToken } = await createSession({ resetWorkspace: false }));
  releaseLiveUpstreams();
  setLiveSessionRunning(true);
  return Response.json(watchSession.getStatePayload());
}

async function handleE2EPersonalState(request: Request): Promise<Response> {
  if (request.method === "GET") return Response.json(personalState);
  const patch = await request.json() as Record<string, unknown>;
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete personalState[key];
    else personalState[key] = value;
  }
  return Response.json(personalState);
}

// The item fields each control reads; any other control ignores them.
type ItemField = "items" | "older" | "item";
const ITEM_FIELDS_BY_ACTION: Partial<Record<string, readonly ItemField[]>> = {
  seed: ["items", "older"],
  item: ["item"],
  recoverItems: ["items"],
};

async function handleE2EChat(request: Request): Promise<Response> {
  const body = await request.json() as {
    action?: string;
    conversationId?: string;
    title?: string;
    item?: ConversationItem;
    items?: ConversationItem[];
    older?: ConversationItem[];
    itemId?: string;
    delta?: string;
    status?: ConversationStatus;
    message?: string;
    capabilities?: ChatCapability[];
    models?: ChatModel[];
    login?: string;
    silent?: boolean;
    commands?: ChatCommand[];
    child?: boolean;
    invalidate?: boolean;
    configuration?: ConversationConfiguration;
    // A seeded conversation's last activity (epoch ms).
    updatedAt?: number;
    reversibleFiles?: ReversibleFileFixture[];
    // A registered agent id (E2E_FAKE_AGENTS); defaults to the first fake.
    agent?: string;
    count?: number;
    // A shell task's fake output: what the task view's pane reads, set or
    // appended to while the task runs (design D7).
    taskId?: string;
    text?: string;
    append?: boolean;
    // Plan usage (design D9): the last-known report and how the next read answers.
    report?: AgentUsageReport | null;
    outcome?: UsageReadOutcome;
    // The real 2.x stack: which router `agents` selects, and the scripted
    // fake OpenCode's controls (`opencode` action).
    stack?: "opencode-v2";
    backgroundPreview?: boolean;
    op?: "step" | "finish" | "raceDeliverOnCancel" | "state" | "resync" | "launchWorker" | "launchRequestWorker" | "workerObservation" | "workerRequest" | "settleWorker" | "settleWorkerWithoutReport" | "workerReport" | "disconnect" | "pauseEvents" | "reconnectEvents" | "externalRevert" | "appendHistory" | "holdNextMessageRead" | "releaseMessageRead" | "loseBackgroundResponse" | "loseWorkerResponse" | "launchShell" | "shellPhase" | "wakeParent" | "losePromptResponse" | "unknownPromptBeforeAdmission" | "loseResumeResponse" | "refuseBackground" | "launchShellOnNextSteer";
    requestKind?: "permission" | "question";
    observed?: boolean;
    revertMessageId?: string | null;
    usedModel?: string;
    usedEffort?: string;
    costUsd?: number;
    providerId?: string;
    shellId?: string;
    shellPhase?: "exit" | "capture" | "captureBeforeRemove";
    background?: boolean;
    workerState?: "completed" | "error" | "cancelled";
    idleOutcome?: Parameters<ReturnType<typeof startOpenCodeV2Fake>["settleWorkerWithoutReport"]>[1];
    childId?: string;
    inboxId?: string;
  };
  // A top-level conversationId, when present, must be a string.
  if (body.conversationId !== undefined && typeof body.conversationId !== "string") {
    return Response.json({ error: `conversationId must be a string, not ${JSON.stringify(body.conversationId)}` }, { status: 400 });
  }
  // The scripted fake OpenCode 2.0.28 behind the real stack. Its controls go
  // straight to that server and ignore `agent`; conversation ids arrive
  // qualified or bare, and the fake works in bare session ids.
  if (body.action === "opencode") {
    if (typeof body.conversationId === "string" && hasEmptyReservedQualifier(body.conversationId)) {
      return Response.json({ error: `malformed conversation id ${JSON.stringify(body.conversationId)}` }, { status: 400 });
    }
    // The scripted server is OpenCode's; another registered agent's id is
    // never one of its sessions.
    const scriptedOwner = typeof body.conversationId === "string" ? qualifyingAgent(body.conversationId) : undefined;
    if (scriptedOwner !== undefined && scriptedOwner !== OPENCODE_AGENT.id) {
      return Response.json({ error: `${body.conversationId} belongs to ${scriptedOwner}, not the scripted OpenCode server` }, { status: 400 });
    }
    if (typeof body.conversationId === "string") body.conversationId = stripAgentQualifier(body.conversationId);
    switch (body.op) {
      case "losePromptResponse":
        openCodeV2Fake.loseNextPromptResponse(); return Response.json({ ok: true });
      case "unknownPromptBeforeAdmission":
        openCodeV2Fake.unknownNextPromptBeforeAdmission(); return Response.json({ ok: true });
      case "loseResumeResponse":
        openCodeV2Fake.loseNextResumeResponse(); return Response.json({ ok: true });
      case "refuseBackground":
        openCodeV2Fake.refuseNextBackground(); return Response.json({ ok: true });
      case "launchShellOnNextSteer":
        if (body.conversationId) { openCodeV2Fake.launchShellOnNextSteer(body.conversationId); return Response.json({ ok: true }); }
        break;
      case "wakeParent":
        if (body.conversationId) { openCodeV2Fake.wakeParent(body.conversationId); return Response.json({ ok: true }); }
        break;
      case "launchShell":
        if (body.conversationId) return Response.json(openCodeV2Fake.launchShell(body.conversationId, body.background !== false));
        break;
      case "shellPhase":
        if (body.shellId && body.shellPhase) { openCodeV2Fake.shellPhase(body.shellId, body.shellPhase); return Response.json({ ok: true }); }
        break;
      case "launchWorker":
        if (body.conversationId) return Response.json(openCodeV2Fake.launchWorker(body.conversationId, body.background !== false, body.childId));
        break;
      case "launchRequestWorker":
        if (body.conversationId) return Response.json(openCodeV2Fake.launchRequestWorker(body.conversationId));
        break;
      case "workerObservation":
        if (body.childId && typeof body.observed === "boolean") { openCodeV2Fake.workerObservation(body.childId, body.observed); return Response.json({ ok: true }); }
        break;
      case "workerRequest":
        if (body.childId && (body.requestKind === "permission" || body.requestKind === "question")) return Response.json(openCodeV2Fake.workerRequest(body.childId, body.requestKind));
        break;
      case "settleWorker":
        if (body.childId) { openCodeV2Fake.settleWorker(body.childId, body.workerState ?? "completed", body.text ?? "Fixture checked."); return Response.json({ ok: true }); }
        break;
      case "settleWorkerWithoutReport":
        if (body.childId && body.idleOutcome) { openCodeV2Fake.settleWorkerWithoutReport(body.childId, body.idleOutcome, body.text ?? "Native child finished."); return Response.json({ ok: true }); }
        break;
      case "workerReport":
        if (body.childId) { openCodeV2Fake.workerReport(body.childId, body.usedModel ?? "Fixture Model", body.usedEffort, body.costUsd, body.providerId); return Response.json({ ok: true }); }
        break;
      case "disconnect":
        openCodeV2Fake.disconnect(); return Response.json({ ok: true });
      case "pauseEvents":
        openCodeV2Fake.pauseEvents(true); return Response.json({ ok: true });
      case "reconnectEvents":
        openCodeV2Fake.pauseEvents(false); return Response.json({ ok: true });
      case "externalRevert":
        if (body.conversationId && body.revertMessageId !== undefined) {
          openCodeV2Fake.externalRevert(body.conversationId, body.revertMessageId);
          return Response.json({ ok: true });
        }
        break;
      case "appendHistory":
        if (body.conversationId) { openCodeV2Fake.appendHistory(body.conversationId, body.count ?? 60); return Response.json({ ok: true }); }
        break;
      case "holdNextMessageRead":
        if (body.conversationId) { openCodeV2Fake.holdNextMessageRead(body.conversationId); return Response.json({ ok: true }); }
        break;
      case "releaseMessageRead":
        openCodeV2Fake.releaseMessageRead(); return Response.json({ ok: true });
      case "resync":
        if (body.conversationId && openCodeV2Projections) {
          openCodeV2Projections.open(body.conversationId).replay.publish({ type: "resync", reason: "retention-gap" });
          return Response.json({ ok: true });
        }
        break;
      case "loseBackgroundResponse":
        openCodeV2Fake.loseNextBackgroundResponse(); return Response.json({ ok: true });
      case "loseWorkerResponse":
        openCodeV2Fake.loseNextWorkerResponse(); return Response.json({ ok: true });
      case "step":
        if (body.conversationId) return Response.json(openCodeV2Fake.step(body.conversationId));
        break;
      case "finish":
        if (body.conversationId) {
          const finished = openCodeV2Fake.finish(body.conversationId, body.text);
          return finished ? Response.json(finished) : Response.json({ error: "no turn is running" }, { status: 409 });
        }
        break;
      case "raceDeliverOnCancel":
        if (body.inboxId) {
          openCodeV2Fake.raceDeliverOnCancel(body.inboxId);
          return Response.json({ ok: true });
        }
        break;
      case "state":
        return Response.json({ ...openCodeV2Fake.state(), ...(body.conversationId && openCodeV2Projections ? {
          workerModels: openCodeV2Projections.open(body.conversationId).filter(item => item.type === "background_task").map(item => item.type === "background_task" ? item.workerSession?.model : undefined),
        } : {}) });
    }
    return Response.json({ error: "invalid chat control" }, { status: 400 });
  }
  // `agent` names a registered id when present; null or any other non-string
  // is rejected below like an unregistered id, never read as "omitted".
  if (body.agent !== undefined && typeof body.agent !== "string") {
    return Response.json({ error: `no e2e agent registered as ${JSON.stringify(body.agent)}` }, { status: 400 });
  }
  // One rule for every id field: a leading segment that names a registered
  // agent is a qualifier, and any other id is a raw provider id. Without
  // `agent`, a qualified id names the owning agent: the top-level
  // conversationId, else usageRead's outcome.conversationId or usageReport's
  // report.conversationId. Remember it before stripping so conversation-scoped
  // controls reach the right fake without every spec spelling `agent:`.
  const usageId: unknown = body.action === "usageRead" ? body.outcome?.conversationId : body.action === "usageReport" ? body.report?.conversationId : undefined;
  if (usageId !== undefined && typeof usageId !== "string") {
    return Response.json({ error: `conversationId must be a string, not ${JSON.stringify(usageId)}` }, { status: 400 });
  }
  const ids = [body.conversationId, usageId].filter((id): id is string => typeof id === "string");
  for (const id of ids) {
    if (hasEmptyReservedQualifier(id)) {
      return Response.json({ error: `malformed conversation id ${JSON.stringify(id)}` }, { status: 400 });
    }
    const qualifier = qualifyingAgent(id);
    // A qualifier must agree with the agent already selected, whether named
    // by `agent` or by an earlier id; a conflict is rejected before stripping.
    if (qualifier !== undefined && body.agent !== undefined && qualifier !== body.agent) {
      return Response.json({ error: `${id} belongs to ${qualifier}, not ${body.agent}` }, { status: 400 });
    }
    body.agent ??= qualifier;
  }
  // Only when no owner came from `agent` or any qualifier does an id's
  // unregistered prefix (`claud:`) matter: it would otherwise silently reach
  // the first fake.
  const unowned = body.agent === undefined ? ids.find(id => id.includes(":")) : undefined;
  if (unowned !== undefined) {
    return Response.json({ error: `${JSON.stringify(unowned)} names no registered agent` }, { status: 400 });
  }
  const targetAgentId = body.agent ?? E2E_DEFAULT_AGENT_ID;
  const targetFake = E2E_FAKES_BY_ID.get(targetAgentId)?.service;
  if (!targetFake) return Response.json({ error: `no e2e agent registered as ${targetAgentId}` }, { status: 400 });
  // The chat wire is agent-qualified ("<agentId>:<id>") while the fakes work
  // in bare provider ids, so specs can use the ids they see in the UI. Nested
  // ids in items: one qualified with the selected agent is stripped, one
  // qualified with another registered agent is rejected before anything is
  // stripped, and any other id (`sub:s1:worker`) stays a raw provider id.
  let foreignId: string | undefined;
  let malformedId: string | undefined;
  // Boxed, so a rejected null is still recorded.
  let nonStringId: { value: unknown } | undefined;
  // Only the fields production's wire mappers address are checked and
  // stripped (mapAddressableItemIds); an opaque payload such as a question's
  // schema passes through untouched.
  // The wire types say string; a fixture can still send anything, and the
  // mapper skips a falsy value (`false`, `0`, `null`). So every addressable
  // field the item carries (ADDRESSABLE_ITEM_ID_FIELDS, the mapper's own
  // list) must be a string, whatever its value; an omitted one is fine.
  const checkItemIdTypes = (value: ConversationItem): void => {
    const record = value as unknown as Record<string, unknown>;
    for (const field of addressableItemIdFields(record.type)) {
      if (Object.hasOwn(record, field) && typeof record[field] !== "string") nonStringId ??= { value: record[field] };
    }
  };
  const ownItemIds = (value: ConversationItem): ConversationItem => mapAddressableItemIds(value, id => {
    if (hasEmptyReservedQualifier(id)) malformedId ??= id;
    const owner = qualifyingAgent(id);
    if (owner !== undefined && owner !== targetAgentId) foreignId ??= id;
    return owner === targetAgentId ? stripAgentQualifier(id) : id;
  });
  // Items are checked only on the actions that consume them; any other
  // control ignores an unused payload, as before. There, `items` and `older`
  // must be lists and every entry an object with a string `type`.
  // Each item-consuming control names the fields it reads; only those are
  // checked, and they must be lists of (or one) object with a string `type`.
  const consumed = typeof body.action === "string" && Object.hasOwn(ITEM_FIELDS_BY_ACTION, body.action) ? ITEM_FIELDS_BY_ACTION[body.action]! : [];
  const isItem = (entry: unknown): boolean => typeof entry === "object" && entry !== null && !Array.isArray(entry) && typeof (entry as { type?: unknown }).type === "string";
  const wellFormed = consumed.every(field => {
    const value = body[field];
    return value === undefined || (field === "item" ? isItem(value) : Array.isArray(value) && value.every(isItem));
  });
  if (!wellFormed) return Response.json({ error: `${consumed.join(" and ")} must hold objects with a string type` }, { status: 400 });
  const entriesOf = (field: ItemField): ConversationItem[] => field === "item" ? (body.item ? [body.item] : []) : body[field] ?? [];
  for (const field of consumed) for (const entry of entriesOf(field)) checkItemIdTypes(entry);
  if (nonStringId !== undefined) return Response.json({ error: `conversation ids must be strings, not ${JSON.stringify(nonStringId.value)}` }, { status: 400 });
  const items = consumed.includes("items") ? body.items?.map(ownItemIds) : body.items;
  const older = consumed.includes("older") ? body.older?.map(ownItemIds) : body.older;
  const item = consumed.includes("item") ? body.item && ownItemIds(body.item) : body.item;
  if (malformedId !== undefined) return Response.json({ error: `malformed conversation id ${JSON.stringify(malformedId)}` }, { status: 400 });
  if (foreignId !== undefined) return Response.json({ error: `${foreignId} does not belong to ${targetAgentId}` }, { status: 400 });
  if (typeof body.conversationId === "string") body.conversationId = stripAgentQualifier(body.conversationId);
  body.items = items;
  body.older = older;
  body.item = item;
  // Every conversation a control returns is qualified with the agent it
  // targeted, so request and response name the same owner.
  // The fakes return bare provider ids, which may contain colons themselves
  // (`sub:s1:worker`). Responses use production's own wire mappers, so a
  // control returns exactly the ids the chat routes would.
  const descriptor = E2E_FAKES_BY_ID.get(targetAgentId)!.descriptor;
  const snapshotJson = (snapshot: ConversationSnapshot) => Response.json(qualifyAgentSnapshot(descriptor, snapshot));
  const summaryJson = (summary: ConversationSummary) => Response.json(qualifyAgentSummary(descriptor, summary));
  const eventJson = (event: ChatEvent) => Response.json(qualifyAgentEvent(descriptor, event));
  switch (body.action) {
    case "agents": {
      // The only stack is "opencode-v2"; any other value, null included, is
      // rejected. It offers one agent, so a count beside it may only be 1.
      // Only an omitted count means one agent; an explicit null is rejected.
      const stacked = body.stack !== undefined;
      if (stacked && body.stack !== "opencode-v2") return Response.json({ error: `unknown stack ${JSON.stringify(body.stack)}` }, { status: 400 });
      const maxCount = stacked ? 1 : fakeRouters.length;
      const agentCount = body.count === undefined ? 1 : body.count;
      if (!Number.isInteger(agentCount) || agentCount < 1 || agentCount > maxCount) {
        return Response.json({ error: `count must be an integer from 1 to ${maxCount}` }, { status: 400 });
      }
      const next = stacked ? openCodeV2Stack(body.backgroundPreview) : fakeRouters[agentCount - 1]!;
      if (next !== activeChatRouter) {
        // Existing SSE subscriptions are bound to their original router;
        // changing the delegating proxy only affects new requests.
        setLiveSessionRunning(false);
        activeChatRouter = next;
        setLiveSessionRunning(true);
      }
      return Response.json({ agents: agentCount, ...(body.stack ? { stack: body.stack } : {}) });
    }
    case "seed":
      return snapshotJson(targetFake.seed(body.title ?? "Fixture conversation", body.items ?? [], body.older ?? [], body.child ?? false, body.configuration, body.updatedAt));
    case "externalCreate":
      return snapshotJson(targetFake.externalCreate(body.title ?? "External conversation", { child: body.child, invalidate: body.invalidate }));
    case "externalRename":
      if (body.conversationId) return summaryJson(targetFake.externalRename(body.conversationId, body.title ?? "Externally renamed", body.invalidate !== false));
      break;
    case "externalDelete":
      if (body.conversationId) return summaryJson(targetFake.externalDelete(body.conversationId, body.invalidate !== false));
      break;
    case "externalSetChild":
      if (body.conversationId && typeof body.child === "boolean") {
        return summaryJson(targetFake.externalSetChild(body.conversationId, body.child, body.invalidate !== false));
      }
      break;
    case "item":
      if (body.conversationId && body.item) return eventJson(targetFake.publishItem(body.conversationId, body.item));
      break;
    case "removeItem":
      if (body.conversationId && body.itemId) return eventJson(targetFake.removeItem(body.conversationId, body.itemId));
      break;
    case "delta":
      if (body.conversationId && body.itemId && typeof body.delta === "string") {
        return eventJson(targetFake.publishDelta(body.conversationId, body.itemId, body.delta));
      }
      break;
    case "status":
      if (body.conversationId && body.status) {
        targetFake.publishStatus(body.conversationId, body.status, body.message);
        return Response.json({ ok: true });
      }
      break;
    case "configuration":
      if (body.conversationId && body.configuration) return eventJson(targetFake.publishConfiguration(body.conversationId, body.configuration));
      break;
    case "reversibleFiles":
      if (body.conversationId) {
        targetFake.configureReversibleFiles(body.conversationId, body.reversibleFiles ?? []);
        return Response.json({ ok: true });
      }
      break;
    case "nextConversationConfiguration":
      targetFake.configureNextConversation(body.configuration ?? {});
      return Response.json({ ok: true });
    case "disconnect":
      targetFake.disconnect();
      return Response.json({ ok: true });
    case "stats":
      // The usage outcome's conversationId goes out qualified with the
      // selected agent, like every other returned id.
      return Response.json({ statusCalls: targetFake.statusCalls, promptAttempts: targetFake.promptAttempts, promptModes: targetFake.promptModes, promptVariants: targetFake.promptVariants, promptConfigurations: targetFake.promptConfigurations, reversibleAttempts: targetFake.reversibleAttempts.map(attempt => ({ ...attempt, conversationId: qualifyConversationId(targetAgentId, attempt.conversationId) })), permissionChoices: targetFake.permissionChoices, usageReadOutcome: { ...targetFake.usageReadOutcome, ...(targetFake.usageReadOutcome.conversationId ? { conversationId: qualifyConversationId(targetAgentId, targetFake.usageReadOutcome.conversationId) } : {}) },
        // Usage reads stay one list across every fake.
        usageReads: E2E_FAKE_AGENTS.flatMap(fake => fake.service.usageReads).map(read => read.mode), ...targetFake.inventoryStats() });
    case "inventoryInvalidate":
      targetFake.invalidateInventory();
      return Response.json({ ok: true });
    case "inventoryInterrupt":
      targetFake.interruptInventoryTransport();
      return Response.json({ ok: true });
    case "inventoryResume":
      targetFake.resumeInventoryTransport();
      return Response.json({ ok: true });
    case "providerPumpRestart":
      targetFake.restartProviderPump();
      return Response.json({ ok: true });
    case "delayNextInventoryList":
      targetFake.delayNextInventoryList();
      return Response.json({ ok: true });
    case "releaseInventoryList":
      targetFake.releaseInventoryList();
      return Response.json({ ok: true });
    case "failPrompt":
      targetFake.failPrompt();
      return Response.json({ ok: true });
    case "refuseCreationForLogin":
      targetFake.refuseCreation(body.silent !== true);
      return Response.json({ ok: true });
    case "failUndo":
      targetFake.failReversible("undo");
      return Response.json({ ok: true });
    case "failRedo":
      targetFake.failReversible("redo");
      return Response.json({ ok: true });
    case "failHistory":
      targetFake.failHistory(false);
      return Response.json({ ok: true });
    case "failOlderHistory":
      targetFake.failHistory(true);
      return Response.json({ ok: true });
    case "failStartup":
      targetFake.failStartup();
      return Response.json({ ok: true });
    case "declareOnly":
      targetFake.declareOnly(body.capabilities ?? []);
      return Response.json({ ok: true });
    case "usageReport":
      // Stored exactly as supplied: the report's id only selected the agent.
      targetFake.setUsageReport(body.report ?? null);
      return Response.json({ ok: true });
    case "usageRead":
      targetFake.setUsageReadOutcome({ ...(body.outcome ?? { outcome: "no-live-session" }), ...(body.outcome?.conversationId ? { conversationId: stripAgentQualifier(body.outcome.conversationId) } : {}) });
      return Response.json({ ok: true });
    case "taskOutput":
      if (body.taskId) {
        targetFake.setTaskOutput(body.taskId, body.text ?? "", body.append === true);
        return Response.json({ ok: true });
      }
      break;
    case "models":
      targetFake.setModels(body.models ?? []);
      return Response.json({ ok: true });
    // The agent's login, as it reports it on status (agent-accounts). The
    // inventory is ticked so an open page re-reads status at once, unless
    // `silent`: a login made in a terminal, which no tick announces.
    case "login":
      targetFake.setLogin(body.login === "ok" || body.login === "missing" || body.login === "unknown" ? body.login : undefined, { silent: body.silent === true });
      return Response.json({ ok: true });
    case "accountChanges":
      return Response.json({ changes: targetFake.accountChanges });
    case "commands":
      targetFake.setExtraCommands(body.commands ?? []);
      return Response.json({ ok: true });
    case "modes":
      targetFake.setModes(body.modes ?? []);
      return Response.json({ ok: true });
    case "recoverItems":
      targetFake.recoverItems(body.conversationId!, body.items ?? []);
      return Response.json({ ok: true });
    case "resync":
      targetFake.rotateGeneration();
      return Response.json({ ok: true });
    case "restart":
      targetFake.restart();
      return Response.json({ ok: true });
  }
  return Response.json({ error: "invalid chat control" }, { status: 400 });
}

// The process's own GitHub backend: the in-memory fake when it opts in with
// UATU_GITHUB_FAKE=1, as a real child has it (hub-fixtures.ts sets it for
// `hubGithubFake` specs, whose children are never reset over HTTP). Never
// the real `gh` transport (github-guard.test.ts checks this file).
// It reads the repository's remote, as a real child's does, so a Hub
// workspace whose origin names octo-org/atlas is answered as that repository.
function environmentGithub(): GithubService | null {
  return process.env[GITHUB_FAKE_ENV] === "1"
    ? new FakeGithubService({
      scenario: process.env[GITHUB_FAKE_SCENARIO_ENV],
      repositoryRoot: id => watchSession.getRepositories()?.find(repository => repository.id === id)?.rootPath ?? null,
    })
    : null;
}

// The PR review backend for the current test: what its reset asked for, else
// the process's own.
let e2eGithub: GithubService | null = environmentGithub();
// The transport fake behind the real service (`github: "transport"`), and the
// bare remotes `/__e2e/github` made for it.
let e2eGithubTransport: FakeGitHub | null = null;
const e2eGithubRemotes: string[] = [];

// The bare remote standing in for GitHub's Git side of #42, once
// `own-pull-request` made it (`push-head` commits there).
let e2eGithubBare: string | null = null;
// Commits on GitHub's side name their own author: the bare remote has no
// identity, and neither has a CI runner's Git.
const GITHUB_GIT_CONFIG = ["-c", "commit.gpgsign=false", "-c", "user.name=GitHub", "-c", "user.email=github@example.test"];

// `/__e2e/github` (transport mode only): makes fixture pull request #42 the
// workspace's own. The checkout moves to its head branch `feature/login` at
// HEAD; a local bare clone stands in for GitHub's Git side (it publishes
// `refs/pull/42/head`, and `url.<bare>.insteadOf` sends every fetch of
// `origin` there: nothing reaches github.com); `files` become #42's changed
// files, with the patches Git computes against `main`. `base` picks D7's case:
// `exact` (GitHub's base commit is `main`, local), `stale` (GitHub's base is
// one commit past the local `origin/main`, published only on the bare remote)
// or `missing` (a base branch that exists nowhere locally). `commit` writes
// and commits files on the branch first (their paths may then be `files`);
// `threadPath` moves #42's line threads (a current one, an old-side one and
// an outdated one) to that file.
type OwnPullRequestBody = { files?: string[]; base?: "exact" | "stale" | "missing"; commit?: Record<string, string>; rename?: { from: string; to: string }; threadPath?: string };
async function makeOwnPullRequest(body: OwnPullRequestBody): Promise<Response> {
  const fake = e2eGithubTransport;
  if (!fake) return Response.json({ error: "reset with github: \"transport\" first" }, { status: 409 });
  const root = activeWorkspaceRoot;
  const git = async (cwd: string, args: string[]) => {
    const result = await safeGit(cwd, [...GITHUB_GIT_CONFIG, ...args]);
    if (!result.ok) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
    return result.stdout.trim();
  };
  const main = await git(root, ["rev-parse", "main"]);
  const bare = await fs.mkdtemp(path.join(os.tmpdir(), "uatu-e2e-github-"));
  e2eGithubRemotes.push(bare);
  await git(os.tmpdir(), ["clone", "--quiet", "--bare", root, bare]);
  await git(root, ["checkout", "--quiet", "-b", "feature/login"]);
  if (body.commit || body.rename) {
    if (body.rename) await git(root, ["mv", "--", body.rename.from, body.rename.to]);
    for (const [relativePath, contents] of Object.entries(body.commit ?? {})) {
      await fs.writeFile(path.join(root, relativePath), contents, "utf8");
      await git(root, ["add", "--", relativePath]);
    }
    await git(root, ["commit", "--quiet", "-m", "pull request files"]);
    await git(bare, ["fetch", "--quiet", root, "feature/login"]);
  }
  const head = await git(root, ["rev-parse", "HEAD"]);
  await git(bare, ["update-ref", "refs/pull/42/head", head]);
  await git(root, ["config", `url.${bare}.insteadOf`, "git@github.com:acme/widgets.git"]);
  const base = body.base ?? "exact";
  if (base === "missing") {
    fake.setBase(42, "release/9.9", "9".repeat(40));
  } else {
    await git(root, ["update-ref", "refs/remotes/origin/main", main]);
    let baseOid = main;
    if (base === "stale") {
      baseOid = await git(bare, ["commit-tree", `${main}^{tree}`, "-p", main, "-m", "main moved on GitHub"]);
      await git(bare, ["update-ref", "refs/heads/main", baseOid]);
    }
    fake.setBase(42, "main", baseOid);
  }
  fake.pushHead(42, head);
  const files = [];
  for (const file of body.files ?? []) {
    const previous = body.rename?.to === file ? body.rename.from : undefined;
    const diff = await git(root, ["diff", "--no-ext-diff", `${main}...HEAD`, "--", file, ...(previous ? [previous] : [])]);
    const patch = diff.includes("@@") ? diff.slice(diff.indexOf("@@")) : "";
    const additions = patch.split("\n").filter(line => line.startsWith("+")).length;
    const deletions = patch.split("\n").filter(line => line.startsWith("-")).length;
    files.push({ filename: file, status: previous ? "renamed" : diff.includes("new file mode") ? "added" : "modified", previous_filename: previous, additions, deletions, changes: additions + deletions, patch });
  }
  fake.setFiles(42, files);
  if (body.threadPath) {
    for (const thread of fake.record(42).reviewThreads.nodes) {
      if (thread.subjectType === "LINE") thread.path = body.threadPath;
    }
  }
  e2eGithubBare = bare;
  return Response.json({ ok: true, head, main });
}

// `/__e2e/github { action: "push-head", files }`: #42 gets a new commit on
// GitHub only. The commit is made in the bare remote (root-level `files`
// rewritten), published as `refs/pull/42/head`, and named by the transport
// fake; the checkout doesn't have it until a fetch.
async function pushOwnPullRequestHead(body: { files?: Record<string, string> }): Promise<Response> {
  const fake = e2eGithubTransport;
  const bare = e2eGithubBare;
  if (!fake || !bare) return Response.json({ error: "make the own pull request first" }, { status: 409 });
  const git = async (args: string[], input?: string) => {
    const result = await safeGit(bare, [...GITHUB_GIT_CONFIG, ...args], input === undefined ? {} : { input });
    if (!result.ok) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
    return result.stdout.trim();
  };
  const previous = await git(["rev-parse", "refs/pull/42/head"]);
  const entries = new Map((await git(["ls-tree", previous])).split("\n").filter(Boolean).map(line => [line.slice(line.indexOf("\t") + 1), line]));
  for (const [name, contents] of Object.entries(body.files ?? {})) {
    const blob = await git(["hash-object", "-w", "--stdin"], contents);
    entries.set(name, `100644 blob ${blob}\t${name}`);
  }
  const tree = await git(["mktree"], `${[...entries.values()].join("\n")}\n`);
  const head = await git(["commit-tree", tree, "-p", previous, "-m", "more work on GitHub"]);
  await git(["update-ref", "refs/pull/42/head", head]);
  fake.pushHead(42, head);
  return Response.json({ ok: true, head });
}

// The HTML view token table runs on a clock tests can move forward
// (`POST /__e2e/html-view-clock {advanceMs}`), so a test can expire every
// minted token without waiting an hour. Only ever moves forward.
let htmlViewClockOffsetMs = 0;
const htmlViewTokens = createHtmlViewTokenTable({ now: () => Date.now() + htmlViewClockOffsetMs });

// Render requests and the render tools (add-html-view-and-agent-render D7).
// Scripted calls come from `POST /__e2e/render-tool {tool, args,
// conversationId}`, standing in for an agent. Prompts reaching this harness
// directly are unsigned, so it acts as the live stream's one user ("e2e");
// under a Hub the prompting user comes from the signed policy as in
// production. The claim timeout is short (UATU_E2E_RENDER_CLAIM_TIMEOUT_MS)
// so no-tab and lost-page paths answer within a test's patience.
const renderRequests = new RenderRequests({
  ...(E2E_HUB_CHILD ? {} : { localUser: "e2e" }),
  claimTimeoutMs: Number(process.env.UATU_E2E_RENDER_CLAIM_TIMEOUT_MS ?? 4_000),
  publishPage: (conversationId, path) => chatService.publishRenderPage(conversationId, path),
});
const renderTools = createRenderToolGroup({ requests: renderRequests, resolvePath: input => resolveRenderPath(watchSession, input) });

async function handleE2ERenderTool(request: Request): Promise<Response> {
  const body = await request.json() as { tool?: string; args?: unknown; conversationId?: string };
  const tool = renderTools.tools.find(candidate => candidate.name === body.tool);
  if (!tool) return Response.json({ error: "unknown render tool" }, { status: 400 });
  return Response.json(await invokeUatuTool(tool, body.args ?? {}, { conversationId: body.conversationId }));
}

let server: ReturnType<typeof Bun.serve>;
let boundary: MediaHttpBoundary<ReturnType<typeof Bun.serve>> | undefined;
let workspaceRoutes!: ReturnType<typeof buildRoutes>;
const mediaPath = `${E2E_BASE_PATH}api/media`;
const inner = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  idleTimeout: SERVE_IDLE_TIMEOUT_SECONDS,
  // Serve the HTMLBundle as a production bundle, as the compiled binary
  // does. Bun 1.4's default (`NODE_ENV !== "production"`) is its dev server: an
  // HMR websocket that reloads every open test page when src/ changes
  // mid-run, and a <bun-hmr> error overlay that can cover the page (and
  // swallow clicks) when the process behind it stops. The bundle stays
  // unminified through tests/e2e/bunfig.toml, which the spawners pass.
  development: false,
  routes: {
    // The HTMLBundle MUST be a literal at this call site (see the matching
    // comment in src/cli.ts) so Bun's bundler can wire up the chunk URLs.
    // INTERNAL_SHELL_PATH backs spaShellResponse's cache fetch; "/" serves
    // through spaShellResponse like production so the e2e suite exercises
    // the same no-cache HTML + prefixed bundle-asset flow browsers get.
    [INTERNAL_SHELL_PATH]: index,
    // Under a hub prefix the root and the live stream belong to the hub;
    // the prefix root resolves through the navigation fallback instead (as
    // in cli.ts). Cast: TS types the conditional spread's keys as
    // optional-undefined, which Bun's Routes type rejects.
    ...((E2E_HUB_CHILD
      ? {}
      : {
          "/": { GET: () => spaShellResponse(server) },
          [LIVE_STREAM_PATH]: {
            GET: (request: Request) => liveEndpoint.openStream(request, E2E_LIVE_PRINCIPAL),
          },
          [`${LIVE_STREAM_PATH}/:streamId/subscriptions`]: {
            POST: (request: Request & { params: { streamId: string } }) =>
              liveEndpoint.changeSubscriptions(request, request.params.streamId, E2E_LIVE_PRINCIPAL),
          },
        }) as Record<string, never>),
    ...(workspaceRoutes = buildRoutes({
      mode: "e2e",
      assets: {
        mermaid: mermaidAsset,
        logo: logoAsset,
        icon192: icon192Asset,
        icon512: icon512Asset,
        manifest: manifestAsset,
        fonts: {
          hackMono: hackMonoFontAsset,
          hackLicense: hackLicenseAsset,
          nerdFontsLicense: nerdFontsLicenseAsset,
          notices: fontNoticesAsset,
        },
      },
      getSession: () => watchSession,
      chatService,
      getWorkspaceCredential: () => sessionToken,
      basePath: E2E_BASE_PATH,
      childPolicy: childPolicy?.basePath === E2E_BASE_PATH ? childPolicy : undefined,
      // A hub owns its origin root, as production's child invocation declares.
      ...(E2E_HUB_CHILD ? { manifestScope: "origin" as const } : {}),
      handleE2EReset,
      handleE2EPersonalState,
      handleE2EChat,
      // Read per request: a reset may switch the fake on or off. Never the
      // real `gh` transport (github-guard.test.ts checks this file).
      get github() { return e2eGithub; },
      htmlViewTokens,
      renderRequests,
    })),
  },
  fetch: async (request, srv) => {
    request = boundary?.normalizeRequest(request) ?? request;
    srv = boundary?.server ?? srv;
    const url = new URL(request.url);
    // Root-relative for the comparisons below; outside the prefix the
    // fallback answers 404 itself.
    const pathname = stripBasePath(url.pathname, E2E_BASE_PATH);
    if (pathname === "/__e2e/github" && request.method === "POST") {
      const body = (await request.json().catch(() => ({}))) as { action?: string };
      if (body.action === "own-pull-request") return makeOwnPullRequest(body as OwnPullRequestBody);
      if (body.action === "push-head") return pushOwnPullRequestHead(body as { files?: Record<string, string> });
      // `{ action: "rate-limit", on }`: GitHub refuses every request (a
      // primary limit resetting in 15 min) until `on: false`.
      if (body.action === "rate-limit") {
        if (!e2eGithubTransport) return Response.json({ error: "reset with github: \"transport\" first" }, { status: 409 });
        e2eGithubTransport.setRateLimit((body as { on?: boolean }).on === false ? null : { kind: "primary", resetAt: Date.now() + 15 * 60_000 });
        return Response.json({ ok: true });
      }
      return Response.json({ error: "unknown action" }, { status: 400 });
    }
    if (pathname === "/__e2e/terminal-sessions-delay") {
      if (request.method === "POST") {
        const body = (await request.json()) as { release?: boolean };
        if (body.release === true) {
          terminalSessionsDelay?.release();
          return Response.json({ ok: true });
        }
        let release!: () => void;
        const released = new Promise<void>(resolve => { release = resolve; });
        terminalSessionsDelay = { armed: true, pending: false, released, release };
        return Response.json({ ok: true });
      }
      return Response.json({ pending: terminalSessionsDelay?.pending ?? false });
    }
    if (pathname === "/__e2e/render-tool" && request.method === "POST") return handleE2ERenderTool(request);
    if (pathname === "/__e2e/html-view-clock" && request.method === "POST") {
      const body = (await request.json()) as { advanceMs?: number };
      if (typeof body.advanceMs === "number" && body.advanceMs > 0) htmlViewClockOffsetMs += body.advanceMs;
      return Response.json({ ok: true });
    }
    if (pathname === "/__e2e/terminal-close-delay" && request.method === "GET") {
      return Response.json({ pending: terminalClosesHeld });
    }
    if (pathname === "/__e2e/terminal-close-delay" && request.method === "POST") {
      const body = (await request.json()) as { ms?: number; hold?: boolean; release?: boolean };
      if (body.release === true) {
        terminalCloseHold?.release();
        terminalCloseHold = null;
        return Response.json({ ok: true });
      }
      if (body.hold === true) {
        let release!: () => void;
        const released = new Promise<void>(resolve => { release = resolve; });
        terminalCloseHold ??= { released, release };
        return Response.json({ ok: true });
      }
      terminalCloseDelayMs = typeof body.ms === "number" && body.ms > 0 ? body.ms : 0;
      return Response.json({ ok: true });
    }
    if (
      terminalSessionsDelay?.armed
      && request.method === "GET"
      && pathname === "/api/terminal/sessions"
    ) {
      // Consume the arming immediately so only THIS read is held — a second
      // read arriving during the delay must pass through at full speed, or
      // the out-of-order scenario the test stages collapses back into FIFO.
      const delay = terminalSessionsDelay;
      delay.armed = false;
      delay.pending = true;
      const response = await fetchFallback(request, srv);
      await delay.released;
      delay.pending = false;
      return response;
    }
    return fetchFallback(request, srv);
  },
  websocket: terminalServer
    ? {
        open: socket => {
          void terminalServer.open(socket as never);
        },
        message: (socket, msg) => {
          terminalServer.message(socket as never, msg as never);
        },
        close: (socket, code) => {
          // A held close keeps the departing socket as the PTY's holder for
          // the armed window; an attach arriving meanwhile is refused as a
          // collision exactly as a late browser teardown would produce.
          if (terminalCloseHold) {
            terminalClosesHeld += 1;
            void terminalCloseHold.released.then(() => {
              terminalClosesHeld -= 1;
              terminalServer.close(socket as never, code);
            });
            return;
          }
          if (terminalCloseDelayMs > 0) {
            terminalClosesHeld += 1;
            setTimeout(() => {
              terminalClosesHeld -= 1;
              terminalServer.close(socket as never, code);
            }, terminalCloseDelayMs);
            return;
          }
          terminalServer.close(socket as never, code);
        },
      }
    : undefined,
});
boundary = startMediaHttpBoundary({ server: inner, hostname: "127.0.0.1", port: E2E_PORT,
  isMediaRequest: request => new URL(request.url).pathname === mediaPath,
  fetch: request => (workspaceRoutes[mediaPath] as { GET(request: Request): Response | Promise<Response>; HEAD(request: Request): Response | Promise<Response> })[request.method as "GET" | "HEAD"](request),
});
server = boundary.server;
await boundary.ready;

const navigationFetch = createNavigationFetchHandler({
  getUnscopedRoots: () => watchSession.getUnscopedRoots(),
  ensureDocument: id => watchSession.ensureDocument(id),
  pinDocument: id => watchSession.pinDocument(id),
  isIndexComplete: () => watchSession.getDiscoveryState().status === "ready",
  getEntries: () => activeEntries,
  getRespectGitignore: () => activeRespectGitignore,
  getServer: () => server,
  basePath: E2E_BASE_PATH,
});

const fetchFallback = buildFetchFallback({
  getTerminalServer: () => terminalServer,
  getTerminalToken: () => sessionToken,
  navigationFetch,
  basePath: E2E_BASE_PATH,
});

// The readiness line the spawning fixture waits for. A hub child announces
// its prefixed session URL, the shape the hub's backend contract expects.
console.log(E2E_HUB_CHILD
  ? formatReadyLine(server.port!, E2E_BASE_PATH, privateBootstrap ? sessionToken : undefined)
  : formatReadyLine(server.port!, "/"));

let shuttingDown = false;
const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  renderRequests.dispose();
  liveEndpoint.endAll();
  liveBroker.dispose();
  for (const router of fakeRouters) await router.dispose().catch(() => undefined);
  await openCodeV2Router?.dispose().catch(() => undefined);
  await openCodeV2Fake.stop().catch(() => undefined);
  // Every router holding the visual store is disposed above.
  await fs.rm(visualStateRoot, { recursive: true, force: true }).catch(() => undefined);
  await watchSession.stop();
  await server.stop(true);
  process.exit(0);
};

process.on("SIGINT", () => {
  void shutdown();
});
process.on("SIGTERM", () => {
  void shutdown();
});
// Set by the spawning fixture or hub (which hold our stdin pipe): EOF means
// the parent is gone, so exit rather than hold the port its replacement is
// given. Bun reports one EOF as both `end` and `close`.
if (process.env.UATU_E2E_EXIT_ON_STDIN_CLOSE === "1") {
  process.stdin.resume();
  process.stdin.on("end", () => void shutdown());
  process.stdin.on("close", () => void shutdown());
}

async function createSession(options: { resetWorkspace: boolean }) {
  const token = mintSessionToken();
  if (options.resetWorkspace) {
    activeWorkspaceRoot = E2E_WORKSPACE_ROOT;
    await resetE2EWorkspace();
  }
  const entryPaths = activeFilePath
    ? [`${activeWorkspaceRoot}/${activeFilePath}`]
    : [activeWorkspaceRoot, ...(secondRepositoryRoot ? [secondRepositoryRoot] : [])];
  const entries = await resolveWatchRoots(entryPaths, process.cwd());
  activeEntries = entries;
  const heldDiscovery = discoveryGate;
  const heldRepository = repositoryGate;
  const session = createWatchSession(entries, activeFollow, {
    usePolling: !nativeWatch,
    respectGitignore: activeRespectGitignore,
    terminalEnabled,
    ...(heldDiscovery || failDiscovery ? { classify: async (file: string, name?: string) => {
      if (file.endsWith("/indexing-gate.unknown")) {
        if (heldDiscovery) await heldDiscovery.promise;
        if (failDiscovery) throw new Error("Controlled indexing failure");
      }
      return classifyFile(file, name);
    } } : {}),
    ...(heldRepository ? { collectRepositories: async (...args: Parameters<typeof collectRepositorySnapshots>) => {
      await heldRepository.promise;
      return collectRepositorySnapshots(...args);
    } } : {}),
  });
  const started = session.start();
  if (heldDiscovery) void started.catch(error => console.error(error));
  else await started;
  return { session, token };
}

// `docs-site`: a one-commit repository on `main` with no remote.
async function initSecondRepository(first = false): Promise<string> {
  const root = path.join(await fs.mkdtemp(path.join(os.tmpdir(), first ? "uatu-e2e-first-" : "uatu-e2e-second-")), "docs-site");
  await fs.mkdir(root, { recursive: true });
  await fs.writeFile(path.join(root, "GUIDE.md"), "# Docs site\n\nThe second repository.\n", "utf8");
  await safeGit(root, ["init", "--initial-branch=main"]);
  await safeGit(root, ["add", "."]);
  await safeGit(root, ["-c", "commit.gpgsign=false", "-c", "user.name=Uatu Test", "-c", "user.email=uatu@example.test", "commit", "-m", "docs site"]);
  return root;
}

async function initE2EGitRepository() {
  await fs.rm(path.join(activeWorkspaceRoot, ".git"), { recursive: true, force: true });
  await safeGit(activeWorkspaceRoot, ["init", "--initial-branch=main"]);
  await safeGit(activeWorkspaceRoot, ["config", "user.email", "uatu@example.test"]);
  await safeGit(activeWorkspaceRoot, ["config", "user.name", "Uatu Test"]);
  await safeGit(activeWorkspaceRoot, ["add", "."]);
  await safeGit(activeWorkspaceRoot, ["-c", "commit.gpgsign=false", "commit", "-m", "initial fixture"]);
  await safeGit(activeWorkspaceRoot, ["checkout", "-b", "feature/review-load"]);
  await fs.writeFile(path.join(activeWorkspaceRoot, "feature.md"), "# Feature\n\nCommitted branch change.\n", "utf8");
  await safeGit(activeWorkspaceRoot, ["add", "feature.md"]);
  await safeGit(activeWorkspaceRoot, [
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-m",
    "add feature doc",
    "-m",
    "Full commit message body for review-load hover.",
  ]);
  for (let index = 1; index <= 12; index += 1) {
    await fs.writeFile(path.join(activeWorkspaceRoot, `history-${index}.md`), `# History ${index}\n`, "utf8");
    await safeGit(activeWorkspaceRoot, ["add", `history-${index}.md`]);
    await safeGit(activeWorkspaceRoot, [
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-m",
      `history commit ${index}`,
    ]);
  }
}
