// Shared Bun.serve route table used by both the production CLI server
// (cli.ts) and the e2e test harness server (tests/e2e/server.ts). Twelve
// of the fourteen routes are identical between the two; the rest are gated
// on the `mode` discriminator below.
//
// This module is the single home for the HTTP surface: the static route
// table (`buildRoutes`) plus the catch-all fetch fallback
// (`buildFetchFallback`) that handles the terminal WebSocket upgrade,
// `/api/auth`, the terminal-sessions inventory, and navigation dispatch.
// Both server entry points obtain both pieces here with mode-specific deps.

import type { Serve } from "bun";
import path from "node:path";

import { ChatQueueFullError, CommandAttachmentsError, CommandSteeringError, ConversationRenameUnsupportedError, InteractionConflictError, InvalidConversationTitleError, InvalidModeSelectionError, InvalidModelSelectionError, InvalidPermissionChoiceError, InvalidVariantSelectionError, QueuedMessageNotHeldError, ReversibleHistoryUnsupportedError, ScheduledWakeupsUnsupportedError, SendNowUnavailableError, SendNowUnsupportedError, SideGenerationUnsupportedError, SteerAlreadyDeliveredError, SteeringUnsupportedError, SteerRefusedError, SteerWithdrawalUnconfirmedError, UnknownAttachmentError, UsageUnsupportedError } from "../chat/adapter/errors";
import { AttachmentStoreError } from "../chat/attachment-store";
import { AgentLoginRequiredError, OperationOutcomeUnknownError, BackgroundTaskUnavailableError, InvalidQuestionAnswerError, ReleaseUnavailableError, ReversibleHistoryTargetError, ScheduledWakeupUnavailableError } from "../chat/provider";
import { createWatchedVisualReader, VISUAL_CSP } from "../chat/visual-store";
import { encodeReplayCursor } from "../chat/replay";
import { type NotificationFrame } from "../chat/notification-feed";
import { WorkerEvidenceError } from "../chat/worker-dismissal-evidence";
import { HistoryChangedError } from "../chat/history-position";
import { resolveStartupTimeoutMs } from "../chat/opencode/opencode-service";
import { ChatUnavailableError } from "../chat/service";
import { UnknownAgentError, type MultiAgentWorkspaceChatService } from "../chat/agents";
import { CHAT_ATTACHMENT_MAX_BYTES, CHAT_ATTACHMENT_MIME_TYPES, CHAT_ATTACHMENTS_PER_MESSAGE, TASK_OUTPUT_TAIL_DEFAULT_BYTES, TASK_OUTPUT_TAIL_MAX_BYTES, type MessageAttachment, type MessageDelivery, type ModelSelection, type PermissionOutcome, type QuestionOutcome, type UsageReadMode, type ChatAccountChange } from "../chat/types";
import { ConversationNotFoundError } from "../chat/workspace";
import { StreamLifecycleMetrics, type StreamOutcome } from "../debug/stream-metrics";
import { getDocumentDiff } from "../document/diff";
import { collectFileFacts } from "../document/file-facts";
import {
  authProbeResponse,
  constantTimeEqual,
  formatTerminalCookie,
  hasValidTerminalCredentials,
  hasValidWorkspaceCredentials,
  isAllowedOrigin,
} from "../terminal/auth";
import type { createTerminalServer } from "../terminal/server";
import { handleTerminalSessionsRoute } from "../terminal/sessions-route";
import { joinBasePath, stripBasePath } from "../shared/base-path";
import { CHAT_PROMPT_BYTES } from "../shared/chat-limits";
import { DOCUMENT_NOT_READABLE_ERROR } from "../shared/document-errors";
import { CHAT_OPERATION_RECEIPT_HEADER, decodeHubUser, HUB_USER_HEADER, SESSION_REPLAY_RESYNC_HEADER, validChatOperationReceipt } from "../session-contract/headers";
import { RENDER_RESULT_BODY_MAX_BYTES, RenderRequests } from "../chat/uatu-tools/render-requests";
import {
  SESSION_ACCOUNTS_CHANGED_PATH,
  SESSION_ACTIVITY_EVENT,
  SESSION_ACTIVITY_PATH,
  SESSION_CONVERSATION_EVENTS_ROUTE,
  SESSION_CONVERSATION_OPEN_EVENT,
  SESSION_DOCUMENT_EVENTS_PATH,
  SESSION_INVENTORY_EVENTS_PATH,
  SESSION_NOTIFICATIONS_PATH,
  SESSION_POLICY_PROOF_PATH,
  SESSION_RENDER_CLOSED_EVENT, SESSION_RENDER_EVENT, SESSION_RENDER_PAGE_EVENT,
  SESSION_RENDER_EVENTS_PATH,
  SESSION_WORKER_EVIDENCE_ROUTE,
} from "../session-contract/paths";
import { CHILD_POLICY_HEADER, CHAT_ACTION_BODY_BYTES, isChildPolicyAction, type readChildPolicyBootstrap } from "../session-contract/policy";
import type { ChatActionContext } from "../chat/types";
import { findDocument, isViewMode } from "../shared/types";
import { pullRequestRepository } from "../shared/github-contract";
import { parseWatchContext, type WatchContext } from "../shared/watch-context";
import { documentErrorStatus, renderDocument } from "./render-dispatch";
import { createHtmlViewHandler, type HtmlViewMode, isHtmlViewMode, mintHtmlViewUrl } from "./html-view";
import { FRAME_BRIDGE_SCRIPT, frameBridgeTag, RENDER_WRAPPER_CSS, transformHtmlViewPage } from "./html-view-bridge";
import { createHtmlViewTokenTable, type HtmlViewTokenTable } from "./html-view-tokens";
import { buildSearchPattern, searchDocuments } from "./search";
import { isDocumentVisible } from "../shared/file-visibility";
import { FolderListingError, type WatchSession } from "./watch-session";
import { documentDiffReview } from "../github/anchoring";
import { githubRouteHandlers } from "../github/http";
import type { GithubService } from "../github/service";

// How long a pull request list asked for without a repository waits for a
// just-started session's first look at its repositories.
const FIRST_REPOSITORY_LOOK_MS = 10_000;

// Bun.serve's idleTimeout. 0 = disabled: SSE connections and long-lived
// terminal WebSockets must never be reaped by an idle timer.
export const SERVE_IDLE_TIMEOUT_SECONDS = 0;

export type RouteAssets = {
  // The HTML entry (`import index from "./index.html"`) is intentionally
  // NOT here. `Bun.serve`'s bundler analyzes the route literal at the call
  // site to detect HTMLBundle entries and emit their chunk URLs into the
  // compiled binary. If the HTMLBundle is reached through a function-call
  // indirection (like `buildRoutes(...)`), the bundler can't see it and
  // the chunks fail to serve in compiled mode. So `"/": index` stays
  // inline at the Bun.serve call site; only the remaining assets are
  // routed through this builder.
  //
  // The remaining assets are file *paths* produced by `import x from "…"
  // with { type: "file" }`. They're served via `Bun.file(path)`.
  mermaid: string;
  logo: string;
  icon192: string;
  icon512: string;
  manifest: string;
  // Bundled web fonts. Same `with { type: "file" }` mechanism — the
  // strings here are file paths embedded in the compiled binary, served
  // as woff2 (or plain text for the license/notice siblings).
  fonts: {
    hackMono: string;
    hackLicense: string;
    nerdFontsLicense: string;
    notices: string;
  };
};

type BaseDeps = {
  childPolicy?: ReturnType<typeof readChildPolicyBootstrap>;
  assets: RouteAssets;
  // Factory rather than direct reference: the e2e harness re-creates the
  // session on every `/__e2e/reset`, so the routes must read through to the
  // current instance each time they're invoked.
  getSession: () => WatchSession;
  // Mandatory injection keeps production and E2E on the same public route
  // table while allowing the test harness to use a deterministic provider.
  chatService: MultiAgentWorkspaceChatService;
  getWorkspaceCredential: () => string;
  // Normalized base-path prefix (leading + trailing "/"). Every static
  // route key is served under it; "/" (the default) is the identity.
  basePath?: string;
  // Who owns the origin. "base-path" (the default) confines the manifest's
  // `scope` to the base path — right for a generic `--base-path` mount on a
  // shared domain. "origin" widens `scope` to "/" while start_url and icons
  // stay relocated: a hub-served session declares the whole hub origin
  // (dashboard, login, sibling sessions) as in-app, so an installed webapp
  // never shows iOS's out-of-scope browser chrome navigating between them.
  manifestScope?: "base-path" | "origin";
  // GitHub pull request service behind /api/github/*. Absent means
  // GitHub is off (src/github/http.ts). cli.ts passes the real `gh api` service (or the
  // fake with UATU_GITHUB_FAKE=1); the e2e server passes the in-memory fake
  // only when a test's reset asks for it (src/github/service.ts).
  github?: GithubService | null;
  // Optional metrics registry, shared with the watch session so document and
  // Chat stream lifecycles land in one snapshot.
  metrics?: import("../debug/metrics").MetricsRegistry;
  // Test seam: the Chat streams' keepalive cadence. Product code leaves it
  // unset — a focused route test would otherwise have to wait a real 15
  // seconds to observe one comment frame.
  chatKeepaliveMs?: number;
  // Test seam: the HTML view token table (an injected clock). Product code
  // leaves it unset; each route table owns one, empty at start.
  htmlViewTokens?: HtmlViewTokenTable;
  // The session's render requests (add-html-view-and-agent-render D7),
  // shared with the render tools. Absent: the route table owns one that
  // publishes the render page through the chat service.
  renderRequests?: RenderRequests;
};

export type ProdRouteDeps = BaseDeps & {
  mode: "prod";
  // `/debug/metrics` returns 404 unless --debug was passed; the snapshot
  // function is only consulted when `debug` is true.
  debug: boolean;
  getMetricsSnapshot: () => unknown;
};

export type E2ERouteDeps = BaseDeps & {
  mode: "e2e";
  // The reset handler mutates module-level state in tests/e2e/server.ts
  // (active file path, workspace root, follow mode, etc.) and re-creates
  // the watch session, so it stays a callback owned by the caller.
  handleE2EReset: (request: Request) => Promise<Response>;
  // The production endpoint is Hub-owned. The direct-child Playwright
  // harness supplies an in-memory equivalent so resume behavior is testable.
  handleE2EPersonalState: (request: Request) => Promise<Response>;
  handleE2EChat: (request: Request) => Promise<Response>;
};

export type BuildRoutesDeps = ProdRouteDeps | E2ERouteDeps;

// Explicit return type: the prod/e2e conditional otherwise makes this a
// union of two route tables, which Bun.serve's `Routes` generic rejects when
// the result is spread at the call sites.
export function buildRoutes(deps: BuildRoutesDeps): Serve.Routes<unknown, string> {
  const { assets, getSession } = deps;
  deps.chatService.configureVisualReader?.((source, workspacePath) => {
    const policy = getSession().getStaticFilePolicy();
    return createWatchedVisualReader(policy.entries, policy.respectGitignore)(source, workspacePath);
  });
  const basePath = deps.basePath ?? "/";
  const manifestScope = deps.manifestScope ?? "base-path";
  // Static route keys are data to Bun.serve, so prefixing them is enough to
  // move the whole HTTP surface under the base path. (The HTMLBundle route
  // stays a literal at each Bun.serve call site — see RouteAssets.)
  const p = (path: string) => joinBasePath(basePath, path);

  const requestContext = (request: Request): WatchContext | Response => {
    const parsed = parseWatchContext(new URL(request.url).searchParams);
    if ("error" in parsed) {
      return Response.json({ error: parsed.error }, { status: 400 });
    }
    return parsed.context;
  };

  const renderRequests = deps.renderRequests ?? new RenderRequests({
    publishPage: (conversationId, path) => deps.chatService.publishRenderPage?.(conversationId, path),
  });
  const chat = buildChatRoutes(deps, p, renderRequests);
  const media = (request: Request) => {
    if (!hasValidWorkspaceCredentials(request, new URL(request.url), deps.getWorkspaceCredential())) {
      return new Response(null, { status: 401, headers: { "cache-control": "no-store, no-transform", "content-length": "0" } });
    }
    return getSession().mediaResponse(request);
  };
  const provenance = new Map<string, Promise<unknown>>();
  const github = githubRouteHandlers(() => deps.github ?? null, request => {
    if (!hasValidWorkspaceCredentials(request, new URL(request.url), deps.getWorkspaceCredential())) return new Response("Unauthorized", { status: 401 });
    if (!isAllowedOrigin(request.headers.get("origin"), new URL(request.url))) return new Response("Forbidden", { status: 403 });
    return null;
  }, {
    repositoryIds: () => (getSession().getRepositories() ?? []).map(repository => repository.id),
    // A session started a moment ago (another workspace's switcher started
    // it to list its pull requests) may not have looked at its repositories
    // yet: it does now, and the answer waits for that first look, bounded.
    defaultRepositoryId: async () => {
      const session = getSession();
      if (session.repositoryGeneration() === 0) {
        session.requestRepositoryCollection();
        const until = Date.now() + FIRST_REPOSITORY_LOOK_MS;
        while (session.repositoryGeneration() === 0 && Date.now() < until) await Bun.sleep(50);
      }
      return pullRequestRepository(session.getRepositories() ?? [])?.id ?? null;
    },
  });
  const htmlViewTokens = deps.htmlViewTokens ?? createHtmlViewTokenTable();
  const htmlView = createHtmlViewHandler({
    tokens: htmlViewTokens,
    getPolicy: () => getSession().getStaticFilePolicy(),
    basePath,
    transformHtml: transformHtmlViewPage,
    bridgeScript: FRAME_BRIDGE_SCRIPT,
    // An agent's render page of a Markdown or AsciiDoc file: its Rendered
    // payload, as the preview shows it (add-html-view-and-agent-render D7).
    renderWrapper: {
      css: RENDER_WRAPPER_CSS,
      bridgeTag: frameBridgeTag,
      render: async filePath => {
        const document = await getSession().ensureDocument(filePath);
        if (!document || (document.kind !== "markdown" && document.kind !== "asciidoc")) return null;
        const rendered = await renderDocument(getSession().getDocumentRoots(document.id), document.id, { view: "rendered" });
        return { title: rendered.title, html: rendered.html };
      },
    },
  });
  const mintFrameUrl = (documentId: string, rootId?: string, mode?: HtmlViewMode) => mintHtmlViewUrl({
    tokens: htmlViewTokens,
    entries: getSession().getStaticFilePolicy().entries,
    basePath,
    documentId,
    rootId,
    mode,
  });

  const modeRoutes =
    deps.mode === "prod"
      ? buildProdRoutes(deps, p)
      : buildE2ERoutes(deps, p);

  return {
    [p(SESSION_POLICY_PROOF_PATH)]: {
      POST: async (request: Request) => {
        if (!isAllowedOrigin(request.headers.get("origin"), new URL(request.url))) return new Response(null, { status: 403 });
        if (!deps.childPolicy || !request.body) return new Response(null, { status: 503 });
        const reader = request.body.getReader();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("proof timeout")), 500); });
        try {
          let text = "", bytes = 0;
          const decoder = new TextDecoder();
          for (;;) {
            const chunk = await Promise.race([reader.read(), timeout]);
            if (chunk.done) break;
            bytes += chunk.value.byteLength;
            if (bytes > 1024) return new Response(null, { status: 413 });
            text += decoder.decode(chunk.value, { stream: true });
          }
          const data = JSON.parse(text);
          if (!data || Object.keys(data).join() !== "challenge" || typeof data.challenge !== "string") return new Response(null, { status: 400 });
          return Response.json({ proof: deps.childPolicy.proof(data.challenge) }, { headers: { "cache-control": "no-store" } });
        } catch { return new Response(null, { status: 400 }); }
        finally { clearTimeout(timer); void reader.cancel().catch(() => undefined); }
      },
    },
    [p("/assets/mermaid.min.js")]: new Response(Bun.file(assets.mermaid), {
      headers: {
        "content-type": "application/javascript; charset=utf-8",
      },
    }),
    [p("/assets/uatu-logo.svg")]: new Response(Bun.file(assets.logo), {
      headers: {
        "content-type": "image/svg+xml",
        "cache-control": "public, max-age=3600",
      },
    }),
    [p("/assets/icon-192.png")]: new Response(Bun.file(assets.icon192), {
      headers: {
        "content-type": "image/png",
        "cache-control": "public, max-age=86400",
      },
    }),
    [p("/assets/icon-512.png")]: new Response(Bun.file(assets.icon512), {
      headers: {
        "content-type": "image/png",
        "cache-control": "public, max-age=86400",
      },
    }),
    // Under a base path the manifest's root-absolute members (start_url,
    // scope, icon srcs) must relocate with the session, so it is rewritten
    // per-request; at "/" the bundled file serves untouched.
    [p("/manifest.webmanifest")]:
      basePath === "/"
        ? new Response(Bun.file(assets.manifest), {
            headers: {
              "content-type": "application/manifest+json",
              "cache-control": "public, max-age=3600",
            },
          })
        : {
            GET: async () => {
              const manifest = (await Bun.file(assets.manifest).json()) as {
                start_url?: string;
                scope?: string;
                icons?: { src?: string }[];
              };
              if (typeof manifest.start_url === "string") {
                manifest.start_url = joinBasePath(basePath, manifest.start_url);
              }
              if (typeof manifest.scope === "string") {
                // Origin mode: the hub owns its origin root, so the session
                // app's scope is the whole hub — see BaseDeps.manifestScope.
                manifest.scope = manifestScope === "origin" ? "/" : joinBasePath(basePath, manifest.scope);
              }
              for (const icon of manifest.icons ?? []) {
                if (typeof icon.src === "string" && icon.src.startsWith("/")) {
                  icon.src = joinBasePath(basePath, icon.src);
                }
              }
              return Response.json(manifest, {
                headers: {
                  "content-type": "application/manifest+json",
                  "cache-control": "public, max-age=3600",
                },
              });
            },
          },
    [p("/assets/fonts/HackNerdFontMono-Regular.woff2")]: new Response(Bun.file(assets.fonts.hackMono), {
      headers: {
        "content-type": "font/woff2",
        // Immutable: the file is part of the compiled binary and only
        // changes on a new uatu release.
        "cache-control": "public, max-age=31536000, immutable",
      },
    }),
    [p("/assets/fonts/LICENSE-hack.md")]: new Response(Bun.file(assets.fonts.hackLicense), {
      headers: {
        "content-type": "text/markdown; charset=utf-8",
        "cache-control": "public, max-age=86400",
      },
    }),
    [p("/assets/fonts/LICENSE-nerdfonts.txt")]: new Response(Bun.file(assets.fonts.nerdFontsLicense), {
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "public, max-age=86400",
      },
    }),
    [p("/assets/fonts/NOTICES.md")]: new Response(Bun.file(assets.fonts.notices), {
      headers: {
        "content-type": "text/markdown; charset=utf-8",
        "cache-control": "public, max-age=86400",
      },
    }),
    [p("/api/media")]: { GET: media, HEAD: media },
    [p("/api/state")]: {
      GET: async (request: Request) => {
        const context = requestContext(request);
        const requested = new URL(request.url).searchParams.get("documentPath");
        if (requested && !requested.includes("\0") && !requested.split(/[\\/]/).includes("..")) {
          for (const root of getSession().getUnscopedRoots()) {
            if (await getSession().ensureDocument(path.resolve(root.path, requested))) break;
          }
        }
        return context instanceof Response
          ? context
          : Response.json(getSession().getStatePayload(null, context));
      },
    },
    [p("/api/document")]: {
      GET: async (request: Request) => {
        const url = new URL(request.url);
        const context = requestContext(request);
        if (context instanceof Response) return context;
        const documentId = url.searchParams.get("id");
        if (!documentId) {
          return Response.json({ error: "missing document id" }, { status: 400 });
        }

        const rawView = url.searchParams.get("view");
        const view = rawView && isViewMode(rawView) ? rawView : undefined;

        try {
          if (!await getSession().ensureDocument(documentId)) throw new Error("document not found");
          const roots = getSession().getDocumentRoots(documentId, context);
          const rootId = findDocument(roots, documentId)?.rootId;
          const document = await renderDocument(roots, documentId, {
            view,
            frameUrl: id => {
              const url = mintFrameUrl(id, rootId);
              if (url === null) throw new Error("document not found");
              return url;
            },
          });
          return Response.json(document, { headers: { "cache-control": "no-store" } });
        } catch (error) {
          const status = documentErrorStatus(error);
          if (status === 415) {
            return Response.json({ error: "document is not viewable" }, { status });
          }
          if (status === 404) {
            return Response.json({ error: "document not found" }, { status });
          }
          if (status === 403) {
            // Permission denied: about the document, not the server, and the
            // client explains it, so it is not logged (like 404 and 415).
            return Response.json({ error: DOCUMENT_NOT_READABLE_ERROR }, { status });
          }
          // The server failing (a renderer throw, EMFILE, EIO, an unknown
          // error): the client retries, so the session log is the only place
          // the cause shows up. The response body stays generic.
          console.error(`uatu: /api/document render failed for ${documentId}:`, error);
          return Response.json({ error: "document render failed" }, { status });
        }
      },
    },
    [p("/api/document/facts")]: {
      GET: async (request: Request) => {
        const context = requestContext(request);
        if (context instanceof Response) return context;
        const url = new URL(request.url);
        const id = url.searchParams.get("id");
        if (!id) return Response.json({ error: "missing document id" }, { status: 400 });
        const session = getSession();
        const roots = session.getDocumentRoots(id, context);
        const doc = findDocument(roots, id);
        if (!doc) return Response.json({ error: "document not found" }, { status: 404 });
        const revision = session.documentRevision(id);
        const generation = session.repositoryGeneration();
        const key = `${revision}:${generation}:${id}`;
        let pending = provenance.get(key);
        if (!pending) {
          pending = collectFileFacts({ absolutePath: id, rootPath: roots[0]!.path }).then(facts => ({
            revision, generation, git: facts?.git,
            gitState: facts?.git ? "ready" : session.getRepositories(context).some(repo => repo.status === "non-git" && repo.watchedRootIds.includes(doc.rootId)) ? "non-git" : "unavailable",
          }));
          provenance.set(key, pending);
          while (provenance.size > 128) provenance.delete(provenance.keys().next().value!);
        }
        const facts = await pending;
        if (revision !== session.documentRevision(id) || generation !== session.repositoryGeneration()) {
          provenance.delete(key);
          return Response.json({ error: "file facts changed" }, { status: 409 });
        }
        return Response.json(facts, { headers: { "cache-control": "no-store" } });
      },
    },
    // The sandboxed HTML view: authorized by its view token alone, since an
    // opaque-origin frame carries no Uatu cookies. GET/HEAD only; the handler
    // answers every other method 405 (a function route sees all methods, so
    // nothing falls through to navigation).
    [p("/html-view/*")]: htmlView,
    // Mints a view token for one indexed document and answers its page URL.
    // Authenticated and same-origin like the other browser mutations.
    [p("/api/html-view/tokens")]: {
      POST: async (request: Request) => {
        if (!hasValidWorkspaceCredentials(request, new URL(request.url), deps.getWorkspaceCredential())) return new Response("Unauthorized", { status: 401 });
        if (!isAllowedOrigin(request.headers.get("origin"), new URL(request.url))) return new Response("Forbidden", { status: 403 });
        const body = await request.json().catch(() => null) as { id?: unknown; mode?: unknown } | null;
        if (!body || typeof body.id !== "string" || body.id.length === 0 || (body.mode !== undefined && !isHtmlViewMode(body.mode))) {
          return Response.json({ error: "id is required and mode must be one of w, x, wn, xn" }, { status: 400 });
        }
        const document = await getSession().ensureDocument(body.id);
        // SVG is binary but renders as an image in an agent's render page.
        const frameUrl = document && (document.kind !== "binary" || /\.svg$/i.test(document.id)) ? mintFrameUrl(document.id, document.rootId, body.mode) : null;
        if (frameUrl === null) return Response.json({ error: "document not found" }, { status: 404 });
        return Response.json({ frameUrl }, { headers: { "cache-control": "no-store" } });
      },
    },
    [p("/api/index/recover")]: {
      POST: async (request: Request) => {
        if (!hasValidWorkspaceCredentials(request, new URL(request.url), deps.getWorkspaceCredential())) return new Response("Unauthorized", { status: 401 });
        if (!isAllowedOrigin(request.headers.get("origin"), new URL(request.url))) return new Response("Forbidden", { status: 403 });
        await getSession().recover();
        return Response.json({ ok: true });
      },
    },
    // Lists one level of a Git-ignored folder into the shared index. Answers
    // with the document revision that carries the listing, which every client
    // receives as an ordinary patch.
    [p("/api/index/folder")]: {
      POST: async (request: Request) => {
        if (!hasValidWorkspaceCredentials(request, new URL(request.url), deps.getWorkspaceCredential())) return new Response("Unauthorized", { status: 401 });
        if (!isAllowedOrigin(request.headers.get("origin"), new URL(request.url))) return new Response("Forbidden", { status: 403 });
        const body = await request.json().catch(() => null) as { rootId?: unknown; path?: unknown } | null;
        if (!body || typeof body.rootId !== "string" || typeof body.path !== "string") {
          return Response.json({ error: "rootId and path are required" }, { status: 400 });
        }
        try {
          const listed = await getSession().listFolder(body.rootId, body.path);
          return Response.json(listed, { status: listed.status === "missing" ? 404 : 200, headers: { "cache-control": "no-store" } });
        } catch (error) {
          if (error instanceof FolderListingError) return Response.json({ error: error.message }, { status: error.status });
          // Unreadable for another reason: the folder stays, unlisted.
          return Response.json({ error: "folder could not be read" }, { status: 500 });
        }
      },
    },
    [p("/api/repositories/refresh")]: {
      POST: (request: Request) => {
        if (!hasValidWorkspaceCredentials(request, new URL(request.url), deps.getWorkspaceCredential())) return new Response("Unauthorized", { status: 401 });
        if (!isAllowedOrigin(request.headers.get("origin"), new URL(request.url))) return new Response("Forbidden", { status: 403 });
        getSession().requestRepositoryRefresh();
        return Response.json({ ok: true }, { status: 202 });
      },
    },
    [p("/api/document/diff")]: {
      GET: async (request: Request) => {
        const url = new URL(request.url);
        const context = requestContext(request);
        if (context instanceof Response) return context;
        const documentId = url.searchParams.get("id");
        if (!documentId) {
          return Response.json({ error: "missing document id" }, { status: 400 });
        }

        try {
          const roots = getSession().getRoots(context);
          const payload = await getDocumentDiff(
            roots,
            documentId,
            context.compareTarget,
          );
          // Attach file facts so a diff-first load (the /api/document payload
          // was never fetched) can still populate the facts strip's
          // author/sha segments.
          const doc = findDocument(roots, documentId);
          const rootPath = doc ? roots.find(root => root.id === doc.rootId)?.path : undefined;
          const fileFacts = doc && rootPath
            ? await collectFileFacts({ absolutePath: doc.id, rootPath })
            : undefined;
          // Whether this diff is the checked-out branch's pull request's own
          // diff of the file (src/github/anchoring.ts, design D8), from the
          // GitHub service's memory and the checkout: never a GitHub request.
          const review = payload.kind === "text" || payload.kind === "unchanged"
            ? await documentDiffReview(deps.github ?? null, roots, documentId, context.compareTarget).catch(() => null)
            : null;
          return Response.json({ ...payload, ...(fileFacts ? { fileFacts } : {}), ...(review ? { review } : {}) });
        } catch (error) {
          const message = error instanceof Error ? error.message : "";
          if (message === "document not found") {
            return Response.json({ error: "document not found" }, { status: 404 });
          }
          return Response.json({ error: "document diff failed" }, { status: 500 });
        }
      },
    },
    // GitHub pull requests (src/github/http.ts adapts each entry to the
    // GithubService seam). Reads are GETs; every write is POST/PATCH/DELETE
    // behind the workspace credential and origin check.
    [p("/api/github/availability")]: { GET: github.availability },
    [p("/api/github/summary")]: { GET: github.summary },
    [p("/api/github/refresh")]: { POST: github.refresh },
    [p("/api/github/pull-request")]: { GET: github.pullRequest },
    [p("/api/github/pull-requests")]: { GET: github.pullRequests },
    [p("/api/github/markdown")]: { POST: github.markdown },
    [p("/api/github/comments")]: { POST: github.comment },
    [p("/api/github/review")]: { DELETE: github.discardReview },
    [p("/api/github/review/submit")]: { POST: github.submitReview },
    [p("/api/github/review/threads")]: { POST: github.createThread },
    [p("/api/github/review/threads/:threadId/replies")]: { POST: github.reply },
    [p("/api/github/review/threads/:threadId/resolution")]: { POST: github.resolve },
    [p("/api/github/review/comments/:commentId")]: { PATCH: github.editPendingComment, DELETE: github.deletePendingComment },
    [p("/api/github/dev/scenario")]: { POST: github.devScenario },
    // The pull request file view: its explicit head fetch, a file rendered
    // at head or base, the head's tree, and raw blobs for relative images.
    [p("/api/github/fetch-refs")]: { POST: github.fetchRefs },
    [p("/api/github/pull-request/file")]: { GET: github.pullRequestFile },
    [p("/api/github/pull-request/tree")]: { GET: github.pullRequestTree },
    [p("/api/github/pr-blob/*")]: { GET: github.pullRequestBlob },
    [p(SESSION_DOCUMENT_EVENTS_PATH)]: {
      GET: (request: Request) => {
        const context = requestContext(request);
        if (context instanceof Response) return context;
        // A bare marker the client sets when this request replaces a stream it
        // lost. It carries nothing about the old connection — it exists only so
        // recoveries are countable apart from first connects.
        const reconnect = new URL(request.url).searchParams.get("reconnect") === "1";
        return getSession().eventsResponse(context, { reconnect });
      },
    },
    [p("/api/search")]: {
      // Content search across the watched roots. Streams NDJSON — one JSON
      // object per line — rather than buffering the whole sweep: on a docs
      // tree the difference is imperceptible, but pointed at a repository it
      // is the difference between a pane that fills and one that hangs.
      //
      // The corpus is the session's own root groups, so `.gitignore`,
      // `.uatu.json`, binary classification, and the active scope all apply
      // without being reimplemented here.
      GET: (request: Request) => {
        const url = new URL(request.url);
        const context = requestContext(request);
        if (context instanceof Response) return context;
        const query = url.searchParams.get("q") ?? "";
        const options = {
          caseSensitive: url.searchParams.get("case") === "1",
          wholeWord: url.searchParams.get("word") === "1",
          regex: url.searchParams.get("regex") === "1",
        };

        // Reject an unusable pattern before starting a sweep, so the client
        // gets a reportable error rather than an empty result set that looks
        // like "no matches".
        const pattern = buildSearchPattern(query, options);
        if ("error" in pattern) {
          return Response.json({ error: pattern.error }, { status: 400 });
        }

        // `allRoots` is the escape hatch for a scope narrowed so far that
        // search would otherwise be useless — a single-file scope most of all.
        const roots = (
          url.searchParams.get("allRoots") === "1"
            ? getSession().getUnscopedRoots()
            : getSession().getRoots(context)).map(root => ({ ...root, docs: root.docs.filter(doc => isDocumentVisible(doc, context.showIgnored)) }));

        // A superseded query aborts its fetch, but that alone only stops the
        // browser-side consumer — a no-match sweep yields nothing until its
        // final `done`, so without propagation it would keep reading and
        // matching the whole corpus for a reader that is gone. The abort
        // reaches us on two channels depending on timing — `request.signal`
        // when the runtime notices the disconnect, stream `cancel` when the
        // consumer stops reading — so both feed one controller the sweep
        // watches.
        const sweep = new AbortController();
        const stopSweep = () => sweep.abort();
        request.signal.addEventListener("abort", stopSweep, { once: true });

        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            try {
              for await (const event of searchDocuments(
                roots,
                query,
                options,
                undefined,
                undefined,
                sweep.signal,
              )) {
                controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
              }
            } catch {
              // A sweep that dies mid-flight closes the stream; the client
              // reports what it received rather than hanging on more.
            } finally {
              request.signal.removeEventListener("abort", stopSweep);
              try {
                controller.close();
              } catch {
                // Already cancelled by the consumer.
              }
            }
          },
          cancel: stopSweep,
        });

        return new Response(stream, {
          headers: {
            "cache-control": "no-cache",
            "content-type": "application/x-ndjson; charset=utf-8",
          },
        });
      },
    },
    ...chat,
    ...modeRoutes,
  };
}

const CHAT_ID_LIMIT = 512;
const CHAT_CURSOR_LIMIT = 2_048;
const CHAT_TITLE_BYTES = 200;
const CHAT_BODY_BYTES = CHAT_ACTION_BODY_BYTES;
const CHAT_KEEPALIVE_MS = 15_000;
const CHAT_ATTACHMENT_NAME_BYTES = 200;
// Multipart framing around the one file field: boundaries, headers, the
// filename. Generous because it only pre-screens the declared length.
const CHAT_ATTACHMENT_FORM_OVERHEAD_BYTES = 16 * 1024;

type RouteRequest = Request & { params?: Record<string, string> };

function buildChatRoutes(deps: BuildRoutesDeps, p: (path: string) => string, renderRequests: RenderRequests) {
  const keepaliveMs = deps.chatKeepaliveMs ?? CHAT_KEEPALIVE_MS;
  const streamMetrics = new StreamLifecycleMetrics(deps.metrics);
  const authenticated = (request: Request): Response | null => {
    const url = new URL(request.url);
    return hasValidWorkspaceCredentials(request, url, deps.getWorkspaceCredential())
      ? null
      : chatError(401, "authentication required");
  };
  const visualResponse = async (request: RouteRequest, source: boolean): Promise<Response> => {
    const rejected = authenticated(request);
    if (rejected) return rejected;
    const id = routeIdentity(request, "visualId");
    if (id instanceof Response) return id;
    try {
      const stored = await deps.chatService.resolveVisual?.(id);
      const bytes = source && stored?.mimeType === "image/svg+xml" ? stored.sourceBytes : source ? undefined : stored?.bytes;
      if (!stored || !bytes) return chatError(404, "visual not found");
      return new Response(new Uint8Array(bytes), { headers: {
        "content-type": source ? "text/plain; charset=utf-8" : stored.mimeType,
        "content-security-policy": VISUAL_CSP,
        "x-content-type-options": "nosniff",
        "cache-control": "private, max-age=31536000, immutable",
      } });
    } catch (error) { return normalizedChatError(error); }
  };
  const mutationGate = (request: Request): Response | null => {
    const auth = authenticated(request);
    if (auth) return auth;
    return isAllowedOrigin(request.headers.get("origin"), new URL(request.url))
      ? null
      : chatError(403, "cross-origin request rejected");
  };
  // Catalog reads describe one agent; an unscoped read has no answer that is
  // not a guess, so the parameter is required rather than defaulted.
  const withAgentScope = (request: Request, operation: (agentId: string) => Promise<Response>): Promise<Response> | Response => {
    const agentId = new URL(request.url).searchParams.get("agent");
    if (!agentId) return chatError(400, "agent query parameter is required");
    return operation(agentId);
  };
  const run = async (operation: () => Promise<unknown>, status = 200): Promise<Response> => {
    try {
      return Response.json(await operation(), { status, headers: {
        "cache-control": "no-store",
        "x-uatu-chat-startup-read-ms": String((resolveStartupTimeoutMs(process.env) ?? 30_000) + 35_000),
      } });
    } catch (error) {
      return normalizedChatError(error);
    }
  };

  // The conversation's latest prompter, for render work (D7): the Hub user
  // the verified chat policy names, recorded when the workspace admits the
  // message, before the agent runs (its tool calls can arrive before the
  // prompt call returns), and undone if the agent refuses it. A cached
  // receipt's replay is not an admission. An unsigned request names nobody
  // and changes nothing.
  const withPrompterAdmission = (conversationId: string, context: ChatActionContext | undefined): ChatActionContext | undefined =>
    context && { ...context, admit: () => renderRequests.prompters.record(conversationId, context.receiptScope) };
  const renderUser = (request: Request) => decodeHubUser(request.headers.get(HUB_USER_HEADER));

  return {
    // Internal hub-to-child protocol (add-html-view-and-agent-render D7):
    // render requests for the user's open tabs. The Hub's broker relays them
    // as the `render` live topic, to the request's user only.
    [p(SESSION_RENDER_EVENTS_PATH)]: {
      GET: (request: Request) => {
        const rejected = authenticated(request);
        if (rejected) return rejected;
        const encoder = new TextEncoder();
        let unsubscribe = () => {};
        let unsubscribePages = () => {};
        let keepalive: ReturnType<typeof setInterval> | undefined;
        const stop = () => { unsubscribe(); unsubscribePages(); clearInterval(keepalive); };
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            const write = (text: string) => { try { controller.enqueue(encoder.encode(text)); } catch { stop(); } };
            write(": open\n\n");
            unsubscribe = renderRequests.subscribe(
              event => write(`event: ${SESSION_RENDER_EVENT}\ndata: ${JSON.stringify(event)}\n\n`),
              // Tells the Hub a request can no longer be claimed, so it stops
              // resending it to tabs that attach.
              requestId => write(`event: ${SESSION_RENDER_CLOSED_EVENT}\ndata: ${JSON.stringify({ requestId })}\n\n`),
            );
            // Tells that user's tabs their render pages changed (a page
            // released when its tab closed, above all), so a tab showing
            // the viewing state without the chat reads them again.
            unsubscribePages = renderRequests.onPageChange(change => write(`event: ${SESSION_RENDER_PAGE_EVENT}\ndata: ${JSON.stringify(change)}\n\n`));
            keepalive = setInterval(() => write(": keepalive\n\n"), keepaliveMs);
            request.signal.addEventListener("abort", () => { stop(); try { controller.close(); } catch { /* consumer cancelled */ } }, { once: true });
          },
          cancel: stop,
        }), { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store, no-transform", "x-accel-buffering": "no" } });
      },
    },
    // A tab claims a render request: `{claimId?}` (the render page's claim
    // id, for a request that carries one) → 200 `{claimId}`. The Hub stamps
    // the user (HUB_USER_HEADER); 403 another user's, 404 unknown or
    // settled, 409 already claimed or for another tab's page.
    [p("/api/render/:requestId/claim")]: {
      POST: async (request: RouteRequest) => {
        const rejected = mutationGate(request);
        if (rejected) return rejected;
        const requestId = routeIdentity(request, "requestId");
        if (requestId instanceof Response) return requestId;
        const body = await parseJsonObject(request, ["claimId"]);
        if (body instanceof Response) return body;
        if (body.claimId !== undefined && (typeof body.claimId !== "string" || !validIdentity(body.claimId))) return chatError(400, "invalid claimId");
        const outcome = renderRequests.claim(requestId, renderUser(request), body.claimId as string | undefined);
        return outcome.ok ? Response.json({ claimId: outcome.claimId }, { headers: { "cache-control": "no-store" } }) : chatError(outcome.status, outcome.error);
      },
    },
    // The claiming tab's outcome, JSON: `{claimId, page, seq?, data, image?}`
    // or `{claimId, page, seq?, error}`; `image` is `{mimeType: "image/png", data:
    // <base64>}`. The `claimId` query parameter repeats the claim id outside
    // the body, so a body refused unread still names its claim. 204 on
    // acceptance; 400 when the two claim ids disagree; 413 over the size
    // bounds (the request fails only under the winning claim id); 404 once
    // the request has settled, so a late reply is ignored.
    [p("/api/render/:requestId/result")]: {
      POST: async (request: RouteRequest) => {
        const rejected = mutationGate(request);
        if (rejected) return rejected;
        const requestId = routeIdentity(request, "requestId");
        if (requestId instanceof Response) return requestId;
        const user = renderUser(request);
        const queryClaimId = new URL(request.url).searchParams.get("claimId");
        const body = await parseJsonObject(request, ["claimId", "page", "seq", "data", "image", "error"], undefined, RENDER_RESULT_BODY_MAX_BYTES);
        if (body instanceof Response) {
          if (body.status === 413) renderRequests.oversized(requestId, user, queryClaimId);
          return body;
        }
        if (queryClaimId !== null && queryClaimId !== body.claimId) return chatError(400, "claimId query and body disagree");
        const outcome = renderRequests.result(requestId, user, body);
        return outcome.ok ? new Response(null, { status: 204, headers: { "cache-control": "no-store" } }) : chatError(outcome.status, outcome.error);
      },
    },
    // The user's render pages, by conversation: what a page that loaded after
    // the agent opened one reads before its chat surface is shown (the
    // viewing indicator). Reads session memory only; it never starts the
    // agent runtime. Stamped with the Hub user like a claim.
    [p("/api/render/pages")]: {
      GET: (request: RouteRequest) => authenticated(request) ?? Response.json(
        { pages: renderRequests.pagesOf(renderUser(request)) },
        { headers: { "cache-control": "no-store" } },
      ),
    },
    // The render page's holder ends it (its tab was hidden or closed):
    // `{claimId}` → 204, and the conversation's indicator clears. Stamped
    // with the Hub user like a claim; 403 another user's page, 404 no page,
    // 409 another tab's claim.
    [p("/api/render/pages/:conversationId/release")]: {
      POST: async (request: RouteRequest) => {
        const rejected = mutationGate(request);
        if (rejected) return rejected;
        const conversationId = routeIdentity(request, "conversationId");
        if (conversationId instanceof Response) return conversationId;
        const body = await parseJsonObject(request, ["claimId"]);
        if (body instanceof Response) return body;
        if (typeof body.claimId !== "string" || !validIdentity(body.claimId)) return chatError(400, "invalid claimId");
        const outcome = renderRequests.release(conversationId, renderUser(request), body.claimId);
        return outcome.ok ? new Response(null, { status: 204, headers: { "cache-control": "no-store" } }) : chatError(outcome.status, outcome.error);
      },
    },
    // The render page's holder reports that its page navigated itself to
    // another workspace file between calls: `{claimId, page, seq}` → 204, and
    // the new path is published (`page: null` when it left the workspace).
    // `seq` numbers the claim's moves 1, 2, 3…: a report at or below the last
    // applied one is stale (409), so moves apply in the holder's order. Same
    // stamping and refusals as a release, and 400 an invalid path or seq.
    [p("/api/render/pages/:conversationId/moved")]: {
      POST: async (request: RouteRequest) => {
        const rejected = mutationGate(request);
        if (rejected) return rejected;
        const conversationId = routeIdentity(request, "conversationId");
        if (conversationId instanceof Response) return conversationId;
        const body = await parseJsonObject(request, ["claimId", "page", "seq"]);
        if (body instanceof Response) return body;
        if (typeof body.claimId !== "string" || !validIdentity(body.claimId)) return chatError(400, "invalid claimId");
        if (typeof body.page !== "string" && body.page !== null) return chatError(400, "page must be a string or null");
        if (typeof body.seq !== "number") return chatError(400, "seq must be a positive integer");
        const outcome = renderRequests.moved(conversationId, renderUser(request), body.claimId, body.page, body.seq);
        return outcome.ok ? new Response(null, { status: 204, headers: { "cache-control": "no-store" } }) : chatError(outcome.status, outcome.error);
      },
    },
    // Internal hub-to-child protocol (hub-brokered-live-stream D5): the
    // workspace's activity summary for the hub's cross-workspace badge —
    // whether any conversation is working and whether any interaction awaits
    // the user, across every agent, plus unresolved background activity.
    // Three booleans and nothing else: no id,
    // title, or count crosses here. The current summary is sent at once, then
    // again only when it changes. No stream metrics: the hub's broker holds
    // one of these per workspace and owns that picture.
    [p(SESSION_ACTIVITY_PATH)]: {
      GET: async (request: Request) => {
        const rejected = authenticated(request);
        if (rejected) return rejected;
        const abort = new AbortController();
        const onAbort = () => abort.abort();
        if (request.signal.aborted) abort.abort();
        else request.signal.addEventListener("abort", onAbort, { once: true });
        try {
          const changes = await deps.chatService.subscribeActivity({ signal: abort.signal });
          const encoder = new TextEncoder();
          let pending: Promise<IteratorResult<void>> | null = null;
          let sent: string | null = null;
          let finished = false;
          const finish = () => {
            if (finished) return;
            finished = true;
            changes.cancel();
            request.signal.removeEventListener("abort", onAbort);
          };
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              // Headers leave with the first chunk (#350), so open at once
              // rather than when the first summary is computed.
              controller.enqueue(encoder.encode(": open\n\n"));
            },
            async pull(controller) {
              try {
                // The subscription opens with a tick, so the first pull sends
                // the current summary; a later tick that leaves it unchanged
                // sends nothing and waits again.
                while (!abort.signal.aborted) {
                  pending ??= changes.next();
                  const result = await nextChatEvent(pending, keepaliveMs);
                  if (result === "keepalive") {
                    controller.enqueue(encoder.encode(": keepalive\n\n"));
                    return;
                  }
                  pending = null;
                  if (result.done) break;
                  const summary = await deps.chatService.activity();
                  // Rebuilt field by field, never spread: the wire shape is
                  // exactly these three booleans whatever a service returns.
                  const data = JSON.stringify({ working: summary.working === true, awaiting: summary.awaiting === true, unresolved: summary.unresolved === true });
                  if (data === sent) continue;
                  sent = data;
                  controller.enqueue(encoder.encode(`event: ${SESSION_ACTIVITY_EVENT}\ndata: ${data}\n\n`));
                  return;
                }
              } catch {
                // Cancellation closes the transport without an in-band error.
              }
              finish();
              try { controller.close(); } catch { /* consumer cancelled */ }
            },
            cancel() {
              abort.abort();
              finish();
            },
          }, { highWaterMark: 0 });
          return new Response(stream, {
            headers: {
              "cache-control": "no-store, no-transform",
              "content-type": "text/event-stream; charset=utf-8",
              "x-accel-buffering": "no",
            },
          });
        } catch (error) {
          request.signal.removeEventListener("abort", onAbort);
          return normalizedChatError(error);
        }
      },
    },
    [p(SESSION_NOTIFICATIONS_PATH)]: {
      GET: (request: Request) => {
        const rejected = authenticated(request);
        if (rejected) return rejected;
        const feed = deps.chatService.notificationFeed;
        if (!feed) return chatError(503, "notification feed unavailable");
        const cursor = optionalBounded(new URL(request.url).searchParams.get("cursor"), "cursor", CHAT_CURSOR_LIMIT);
        if (cursor instanceof Response) return cursor;
        const subscription = feed.subscribe(cursor, request.signal);
        const encoder = new TextEncoder();
        let pending: Promise<IteratorResult<NotificationFrame>> | null = null;
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) { controller.enqueue(encoder.encode(": open\n\n")); },
          async pull(controller) {
            try {
              pending ??= subscription.next();
              const result = await nextChatEvent(pending, keepaliveMs);
              if (result === "keepalive") { controller.enqueue(encoder.encode(": keepalive\n\n")); return; }
              pending = null;
              if (result.done) { controller.close(); return; }
              controller.enqueue(encoder.encode(`event: notification\nid: ${result.value.cursor}\ndata: ${JSON.stringify(result.value)}\n\n`));
            } catch { subscription.cancel(); try { controller.close(); } catch {} }
          },
          cancel() { subscription.cancel(); },
        }, { highWaterMark: 0 }), { headers: { "content-type": "text/event-stream", "cache-control": "no-store, no-transform", "x-accel-buffering": "no" } });
      },
    },
    // The conversation whose question or permission request has waited the
    // shortest time: what a page opened from an in-app "needs your answer"
    // notice selects (`?awaiting=1`). Workspace-local on purpose — the hub's
    // activity summary says only that something awaits, never which
    // conversation — and bounded to the id: no question, title, or count.
    [p("/api/chat/awaiting")]: {
      GET: (request: Request) => authenticated(request) ?? run(async () => {
        const pending = deps.chatService.notificationFeed?.snapshot() ?? [];
        const newest = pending.reduce<(typeof pending)[number] | null>((best, item) => !best || item.createdAt >= best.createdAt ? item : best, null);
        return { conversationId: newest?.conversationId ?? null };
      }),
    },
    [p("/api/chat/status")]: {
      GET: async (request: Request) => authenticated(request) ?? run(async () => ({
        agents: await deps.chatService.status(),
      })),
    },
    // POST, not a query on /status: retry spawns a process, so it must not sit
    // behind a safe method — and it takes the mutation gate, because a
    // same-site page riding the workspace cookie must not be able to spawn
    // OpenCode either.
    [p("/api/chat/retry")]: {
      POST: async (request: Request) => {
        const rejected = mutationGate(request);
        if (rejected) return rejected;
        const body = await parseJsonObject(request, ["agentId"]);
        if (body instanceof Response) return body;
        if (typeof body.agentId !== "string" || !body.agentId) return chatError(400, "agentId must be a non-empty string");
        return run(() => deps.chatService.retry(body.agentId as string));
      },
    },
    // Hub → child only: a login change made through the Hub's Agent accounts.
    // Behind the mutation gate like retry, since it replays a removal on the
    // workspace's own agent server.
    [p(SESSION_ACCOUNTS_CHANGED_PATH)]: {
      POST: async (request: Request) => {
        const rejected = mutationGate(request);
        if (rejected) return rejected;
        const body = await parseJsonObject(request, ["agentId", "change"]);
        if (body instanceof Response) return body;
        if (typeof body.agentId !== "string" || !body.agentId) return chatError(400, "agentId must be a non-empty string");
        const change = parseAccountChange(body.change);
        if (!change) return chatError(400, "change must be an accounts change");
        return run(async () => {
          await deps.chatService.accountsChanged(body.agentId as string, change);
          return { ok: true };
        });
      },
    },
    [p("/api/chat/models")]: {
      GET: async (request: Request) => authenticated(request) ?? withAgentScope(request, agentId => run(async () => ({
        models: await deps.chatService.models(agentId),
      }))),
    },
    // Plan usage is per login, not per conversation: keyed by agent, like
    // the catalogs. Internal like every child route (contract: workspace-api).
    [p("/api/chat/usage")]: {
      GET: async (request: Request) => authenticated(request) ?? withAgentScope(request, agentId => run(async () => ({
        report: await deps.chatService.usage(agentId),
      }))),
    },
    [p("/api/chat/usage/read")]: {
      POST: async (request: Request) => {
        const rejected = mutationGate(request);
        if (rejected) return rejected;
        const body = await parseJsonObject(request, ["agentId", "requestId", "mode"]);
        if (body instanceof Response) return body;
        if (typeof body.agentId !== "string" || !body.agentId) return chatError(400, "agentId must be a non-empty string");
        const requestId = bodyIdentity(body, "requestId");
        if (requestId instanceof Response) return requestId;
        if (body.mode !== "live-only" && body.mode !== "start") return chatError(400, "mode must be live-only or start");
        return run(() => deps.chatService.readUsage(body.agentId as string, requestId, body.mode as UsageReadMode));
      },
    },
    [p("/api/chat/modes")]: {
      GET: async (request: Request) => authenticated(request) ?? withAgentScope(request, agentId => run(async () => ({
        modes: await deps.chatService.modes(agentId),
      }))),
    },
    [p("/api/chat/commands")]: {
      GET: async (request: Request) => authenticated(request) ?? withAgentScope(request, agentId => run(async () => ({
        commands: await deps.chatService.commands(agentId),
      }))),
    },
    [p("/api/chat/conversations")]: {
      GET: async (request: Request) => authenticated(request) ?? run(async () => ({
        conversations: await deps.chatService.listConversations(),
      })),
      POST: async (request: Request) => {
        const rejected = mutationGate(request);
        if (rejected) return rejected;
        const body = await parseJsonObject(request, ["agentId"]);
        if (body instanceof Response) return body;
        if (body.agentId !== undefined && (typeof body.agentId !== "string" || !body.agentId)) {
          return chatError(400, "agentId must be a non-empty string");
        }
        return run(() => deps.chatService.createConversation(body.agentId as string | undefined), 201);
      },
    },
    // Static route must precede the conversation identity route so "events"
    // is never interpreted as a conversation id.
    [p(SESSION_INVENTORY_EVENTS_PATH)]: {
      GET: async (request: Request) => {
        const rejected = authenticated(request);
        if (rejected) return rejected;
        const abort = new AbortController();
        const onAbort = () => abort.abort();
        if (request.signal.aborted) abort.abort();
        else request.signal.addEventListener("abort", onAbort, { once: true });
        try {
          const events = await deps.chatService.subscribeInventory({ signal: abort.signal });
          const encoder = new TextEncoder();
          const iterator = events[Symbol.asyncIterator]();
          let pending: Promise<IteratorResult<void>> | null = null;
          let finished = false;
          streamMetrics.opened("chat-inventory", { reconnect: new URL(request.url).searchParams.get("reconnect") === "1" });
          // An aborted subscription ends its iterator the same way a genuine
          // end-of-stream does — `done`, or a rejection. Without consulting
          // the signal, the ordinary browser disconnect (the common case on
          // mobile) would be filed as a completion or a failure, and the
          // counters could not answer the one question they exist for.
          const endedBy = (fallback: StreamOutcome): StreamOutcome =>
            abort.signal.aborted ? "cancelled" : fallback;
          const finish = async (outcome: StreamOutcome) => {
            if (finished) return;
            finished = true;
            streamMetrics.closed("chat-inventory", outcome);
            await iterator.return?.().catch(() => undefined);
            events.cancel();
            request.signal.removeEventListener("abort", onAbort);
          };
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              // Headers leave with the first chunk, not before. With no change to
              // report, an idle workspace would hold this stream in CONNECTING for
              // a whole keepalive interval, and the hub broker subscribing to it
              // could not tell a live upstream from a stalled one. Same fix as the
              // conversation route below: open with a comment.
              controller.enqueue(encoder.encode(": open\n\n"));
            },
            async pull(controller) {
              try {
                pending ??= iterator.next();
                const result = await nextChatEvent(pending, keepaliveMs);
                if (result === "keepalive") {
                  controller.enqueue(encoder.encode(": keepalive\n\n"));
                  return;
                }
                pending = null;
                if (!result.done) {
                  const catalogs: Record<string, string> = {};
                  for (const entry of await deps.chatService!.status()) {
                    if (entry.availability.state === "ready" && entry.availability.catalogRevision) catalogs[entry.agent.id] = entry.availability.catalogRevision;
                  }
                  controller.enqueue(encoder.encode(`event: inventory\ndata: ${JSON.stringify({ type: "conversation.inventory", ...(Object.keys(catalogs).length ? { catalogs } : {}) })}\n\n`));
                  return;
                }
                await finish(endedBy("completed"));
              } catch {
                // Cancellation closes the transport without an in-band error.
                await finish(endedBy("failed"));
              }
              try { controller.close(); } catch { /* consumer cancelled */ }
            },
            cancel() {
              abort.abort();
              return finish("cancelled");
            },
          }, { highWaterMark: 0 });
          return new Response(stream, {
            headers: {
              "cache-control": "no-store, no-transform",
              "content-type": "text/event-stream; charset=utf-8",
              "x-accel-buffering": "no",
            },
          });
        } catch (error) {
          request.signal.removeEventListener("abort", onAbort);
          return normalizedChatError(error);
        }
      },
    },
    [p(SESSION_WORKER_EVIDENCE_ROUTE)]: {
      GET: async (request: RouteRequest) => {
        const rejected = authenticated(request);
        if (rejected) return rejected;
        const id = routeIdentity(request, "conversationId");
        if (id instanceof Response) return id;
        if ([...new URL(request.url).searchParams.keys()].some(key => key !== "t")) return chatError(400, "unexpected query parameter");
        if (!deps.chatService.workerEvidence) return chatError(503, "authoritative worker evidence unavailable");
        return run(() => deps.chatService.workerEvidence!(id));
      },
    },
    [p("/api/chat/conversations/:conversationId")]: {
      GET: async (request: RouteRequest) => {
        const rejected = authenticated(request);
        if (rejected) return rejected;
        const id = routeIdentity(request, "conversationId");
        if (id instanceof Response) return id;
        const url = new URL(request.url);
        const cursor = optionalBounded(url.searchParams.get("cursor"), "cursor", CHAT_CURSOR_LIMIT);
        if (cursor instanceof Response) return cursor;
        const rawLimit = url.searchParams.get("limit");
        const limit = rawLimit === null ? undefined : Number(rawLimit);
        if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)) {
          return chatError(400, "limit must be an integer from 1 to 100");
        }
        return run(() => deps.chatService.history(id, { cursor, limit, intent: "front" }));
      },
      PATCH: async (request: RouteRequest) => chatMutation(request, ["requestId", "title"], async (id, body) => {
        const requestId = bodyIdentity(body, "requestId");
        if (requestId instanceof Response) return requestId;
        if (typeof body.title !== "string") return chatError(400, "title must be a string");
        const title = body.title.trim();
        if (!title) return chatError(400, "title must not be empty");
        if (Buffer.byteLength(title) > CHAT_TITLE_BYTES) return chatError(400, "title is too large");
        return run(() => deps.chatService.renameConversation(id, requestId, title));
      }),
    },
    [p(SESSION_CONVERSATION_EVENTS_ROUTE)]: {
      GET: async (request: RouteRequest) => {
        const rejected = authenticated(request);
        if (rejected) return rejected;
        const id = routeIdentity(request, "conversationId");
        if (id instanceof Response) return id;
        const url = new URL(request.url);
        const cursor = optionalBounded(
          url.searchParams.get("cursor") ?? request.headers.get("last-event-id"),
          "cursor",
          CHAT_CURSOR_LIMIT,
        );
        if (cursor instanceof Response) return cursor;
        const abort = new AbortController();
        const onAbort = () => abort.abort();
        request.signal.addEventListener("abort", onAbort, { once: true });
        try {
          const { snapshot, events, replayVisualResyncCursor } = await deps.chatService.subscribe(id, { cursor, signal: abort.signal, reconnect: url.searchParams.get("reconnect") === "1" });
          const encoder = new TextEncoder();
          const iterator = events[Symbol.asyncIterator]();
          let pending = iterator.next();
          let finished = false;
          // The client says whether this replaces a stream it lost. A cursor
          // cannot stand in for that: every stream opened from a snapshot
          // carries one, so inferring recovery from it would count ordinary
          // conversation navigation as a reconnect.
          streamMetrics.opened("chat-conversation", { reconnect: url.searchParams.get("reconnect") === "1" });
          const endedBy = (fallback: StreamOutcome): StreamOutcome =>
            abort.signal.aborted ? "cancelled" : fallback;
          const finish = async (outcome: StreamOutcome) => {
            if (finished) return;
            finished = true;
            streamMetrics.closed("chat-conversation", outcome);
            // A prefetched next() may still await provider traffic. Cancel the
            // source first so generator return() cannot deadlock after resync.
            events.cancel();
            await iterator.return?.().catch(() => undefined);
            request.signal.removeEventListener("abort", onAbort);
          };
          // Pull-driven, one frame per pull: a slow or stalled client stops
          // pulling and the loop stops consuming — a push loop here buffered
          // an unbounded queue inside the ReadableStream for as long as an
          // active agent kept publishing.
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              // The response headers leave with the first chunk, not before, so the
              // stream opens at once with an `open` event rather than waiting for a
              // conversation event or the first keepalive. Its data names the cursor
              // live events follow from: a subscriber that asked for no cursor — the
              // hub's broker opening a shared stream — learns where the stream begins,
              // so it can catch up a later subscriber whose cursor is older instead of
              // skipping it past the gap.
              controller.enqueue(encoder.encode(`event: ${SESSION_CONVERSATION_OPEN_EVENT}\ndata: ${JSON.stringify({ cursor: snapshot.cursor })}\n\n`));
            },
            async pull(controller) {
              try {
                while (!abort.signal.aborted) {
                  const result = await nextChatEvent(pending, keepaliveMs);
                  if (result === "keepalive") {
                    controller.enqueue(encoder.encode(": keepalive\n\n"));
                    return;
                  }
                  if (result.done) break;
                  pending = iterator.next();
                  const event = result.value;
                  const eventId = encodeReplayCursor({ generation: event.generation, sequence: event.sequence });
                  const eventName = event.type === "resync" ? "resync" : "chat";
                  controller.enqueue(encoder.encode(`id: ${eventId}\nevent: ${eventName}\ndata: ${JSON.stringify(event)}\n\n`));
                  if (event.type !== "resync") return;
                  break;
                }
                await finish(endedBy("completed"));
              } catch {
                // A transport cancellation closes the stream without inventing
                // an in-band provider error.
                await finish(endedBy("failed"));
              }
              try { controller.close(); } catch { /* consumer cancelled */ }
            },
            cancel() {
              abort.abort();
              void finish("cancelled");
            },
          });
          return new Response(stream, {
            headers: {
              "cache-control": "no-cache, no-transform",
              "content-type": "text/event-stream; charset=utf-8",
              "x-accel-buffering": "no",
              // Child transport metadata only: no public JSON/event change.
              // The hint cannot name another snapshot or conversation cursor.
              ...(replayVisualResyncCursor === snapshot.cursor ? { [SESSION_REPLAY_RESYNC_HEADER]: replayVisualResyncCursor } : {}),
            },
          });
        } catch (error) {
          request.signal.removeEventListener("abort", onAbort);
          return normalizedChatError(error);
        }
      },
    },
    [p("/api/chat/conversations/:conversationId/prompts")]: {
      POST: async (request: RouteRequest) => chatMutation(request, ["requestId", "text", "model", "mode", "variant", "attachments", "delivery"], async (id, body, context, operationReceipt) => {
        const requestId = bodyIdentity(body, "requestId");
        if (requestId instanceof Response) return requestId;
        if (typeof body.text !== "string") return chatError(400, "text must be a string");
        if (Buffer.byteLength(body.text) > CHAT_PROMPT_BYTES) return chatError(413, "text is too large");
        const model = parseModelSelection(body.model);
        if (model instanceof Response) return model;
        const mode = parseNameSelection(body.mode, "mode");
        if (mode instanceof Response) return mode;
        const variant = parseNameSelection(body.variant, "variant");
        if (variant instanceof Response) return variant;
        // A variant names an effort OF a model, so the pair travels together.
        // Validating a bare variant against server-side memory of "the
        // current model" reads well until that memory is gone — an adapter
        // restart empties it while the session keeps its model — and then
        // the same request flips from accepted to rejected. Requiring the
        // pair makes the contract independent of server lifetime.
        if (variant !== undefined && model === undefined) return chatError(400, "variant requires a model selection");
        const attachments = parsePromptAttachments(body.attachments);
        if (attachments instanceof Response) return attachments;
        // Words or images: a message needs content, and an image-only prompt
        // is content (OpenCode admits empty text with files — verified live).
        if (!body.text.trim() && !attachments?.length) return chatError(400, "text must not be empty");
        // How the message reaches a busy agent (opencode-v2-steering D5):
        // `steer` is honored only where the agent declares steering; the
        // workspace decides and reports what it did.
        const delivery = parseDelivery(body.delivery);
        if (delivery instanceof Response) return delivery;
        return run(() => deps.chatService.prompt(id, requestId, body.text as string, model, mode, variant, attachments, delivery, withPrompterAdmission(id, context), operationReceipt), 202);
      }),
    },
    // Multipart rather than JSON: image bytes ride the request as a file
    // field, so nothing base64-inflates and the JSON prompt payload stays
    // reference-only (spec: attachment bytes stay out of the conversation
    // transport). One image per request keeps refusals attributable.
    [p("/api/chat/conversations/:conversationId/attachments")]: {
      POST: async (request: RouteRequest) => {
        const rejected = mutationGate(request);
        if (rejected) return rejected;
        const id = routeIdentity(request, "conversationId");
        if (id instanceof Response) return id;
        if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("multipart/form-data")) {
          return chatError(415, "content-type must be multipart/form-data");
        }
        // Declared-length gate refuses an honestly oversized body before any
        // read; the streaming gate below is the enforcement that does not
        // trust the client — a chunked upload without Content-Length must
        // not buffer past the cap either. The store re-checks the decoded
        // bytes authoritatively.
        const bodyLimit = CHAT_ATTACHMENT_MAX_BYTES + CHAT_ATTACHMENT_FORM_OVERHEAD_BYTES;
        const declared = Number(request.headers.get("content-length"));
        if (Number.isFinite(declared) && declared > bodyLimit) {
          return chatError(413, "attachment is too large");
        }
        const reader = request.body?.getReader();
        if (!reader) return chatError(400, "missing request body");
        const chunks: Uint8Array[] = [];
        let received = 0;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            received += value.byteLength;
            if (received > bodyLimit) {
              await reader.cancel().catch(() => undefined);
              return chatError(413, "attachment is too large");
            }
            chunks.push(value);
          }
        } catch {
          return chatError(400, "malformed request body");
        }
        const body = new Uint8Array(received);
        let offset = 0;
        for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
        let form: FormData;
        try {
          form = await new Response(body, { headers: { "content-type": request.headers.get("content-type") ?? "" } }).formData();
        } catch {
          return chatError(400, "malformed multipart form data");
        }
        const file = form.get("file");
        if (!(file instanceof Blob)) return chatError(400, 'multipart field "file" must be a file');
        const bytes = new Uint8Array(await file.arrayBuffer());
        return run(() => deps.chatService.saveAttachment(bytes), 201);
      },
    },
    // Visual ids name immutable workspace captures, not arbitrary file paths.
    [p("/api/chat/visuals/:visualId")]: {
      GET: (request: RouteRequest) => visualResponse(request, false),
    },
    [p("/api/chat/visuals/:visualId/source")]: {
      GET: (request: RouteRequest) => visualResponse(request, true),
    },
    // Not conversation-scoped: the id is a workspace-issued uuid and the
    // authorization boundary is the workspace, same as every chat route.
    [p("/api/chat/attachments/:attachmentId")]: {
      GET: async (request: RouteRequest) => {
        const rejected = authenticated(request);
        if (rejected) return rejected;
        const id = routeIdentity(request, "attachmentId");
        if (id instanceof Response) return id;
        try {
          const stored = await deps.chatService.resolveAttachment(id);
          if (stored === null) return chatError(404, "attachment not found");
          return new Response(Bun.file(stored.absolutePath), {
            headers: {
              "content-type": stored.mimeType,
              // Stored bytes never change under an id, so clients may cache
              // hard — but privately, behind the auth that fetched them.
              "cache-control": "private, max-age=31536000, immutable",
              "x-content-type-options": "nosniff",
            },
          });
        } catch (error) {
          return normalizedChatError(error);
        }
      },
    },
    [p("/api/chat/conversations/:conversationId/cancel")]: {
      POST: async (request: RouteRequest) => chatMutation(request, ["requestId"], async (id, body) => {
        const requestId = bodyIdentity(body, "requestId");
        return requestId instanceof Response ? requestId : run(() => deps.chatService.cancel(id, requestId));
      }),
    },
    [p("/api/chat/conversations/:conversationId/undo")]: {
      POST: async (request: RouteRequest) => chatMutation(request, ["requestId"], async (id, body) => {
        const requestId = bodyIdentity(body, "requestId");
        return requestId instanceof Response ? requestId : run(() => deps.chatService.undo(id, requestId));
      }),
    },
    [p("/api/chat/conversations/:conversationId/redo")]: {
      POST: async (request: RouteRequest) => chatMutation(request, ["requestId"], async (id, body) => {
        const requestId = bodyIdentity(body, "requestId");
        return requestId instanceof Response ? requestId : run(() => deps.chatService.redo(id, requestId));
      }),
    },
    [p("/api/chat/conversations/:conversationId/revert")]: {
      POST: async (request: RouteRequest) => chatMutation(request, ["requestId", "messageId"], async (id, body) => {
        const requestId = bodyIdentity(body, "requestId");
        const messageId = bodyIdentity(body, "messageId");
        if (requestId instanceof Response) return requestId;
        return messageId instanceof Response ? messageId : run(() => deps.chatService.revert(id, messageId, requestId));
      }),
    },
    [p("/api/chat/conversations/:conversationId/restore")]: {
      POST: async (request: RouteRequest) => chatMutation(request, ["requestId", "messageId"], async (id, body) => {
        const requestId = bodyIdentity(body, "requestId");
        const messageId = bodyIdentity(body, "messageId");
        if (requestId instanceof Response) return requestId;
        return messageId instanceof Response ? messageId : run(() => deps.chatService.restore(id, messageId, requestId));
      }),
    },
    [p("/api/chat/conversations/:conversationId/queue/:messageId")]: {
      // Removes a held message, or withdraws a steer from the agent (D7).
      DELETE: async (request: RouteRequest) => chatMutation(request, ["requestId"], async (id, body) => {
        const messageId = routeIdentity(request, "messageId");
        if (messageId instanceof Response) return messageId;
        const requestId = bodyIdentity(body, "requestId");
        return requestId instanceof Response ? requestId : run(() => deps.chatService.removeQueued(id, messageId, requestId));
      }),
      // Switches a pending message between steer and queue (D7, D8).
      PATCH: async (request: RouteRequest) => chatMutation(request, ["requestId", "delivery"], async (id, body, context, operationReceipt) => {
        const messageId = routeIdentity(request, "messageId");
        if (messageId instanceof Response) return messageId;
        const requestId = bodyIdentity(body, "requestId");
        if (requestId instanceof Response) return requestId;
        const delivery = parseDelivery(body.delivery);
        if (delivery instanceof Response) return delivery;
        if (delivery === undefined) return chatError(400, "delivery must be steer or queue");
        return run(() => deps.chatService.changeDelivery(id, messageId, requestId, delivery, context, operationReceipt));
      }),
    },
    // Discards only a settled unknown admission's local record; never cancels or resends.
    [p("/api/chat/conversations/:conversationId/queue/:messageId/discard-unconfirmed")]: {
      POST: async (request: RouteRequest) => chatMutation(request, ["requestId", "uncertaintyId"], async (id, body) => {
        const messageId = routeIdentity(request, "messageId");
        if (messageId instanceof Response) return messageId;
        const requestId = bodyIdentity(body, "requestId");
        if (requestId instanceof Response) return requestId;
        const uncertaintyId = bodyIdentity(body, "uncertaintyId");
        return uncertaintyId instanceof Response ? uncertaintyId : run(() => deps.chatService.discardUnconfirmedSteer(id, messageId, requestId, uncertaintyId));
      }),
    },
    // Sends a pending message now (D8). The prompter stays as it is: the
    // message's own prompt recorded its sender, whoever sends it now.
    [p("/api/chat/conversations/:conversationId/queue/:messageId/send-now")]: {
      POST: async (request: RouteRequest) => chatMutation(request, ["requestId"], async (id, body, context, operationReceipt) => {
        const messageId = routeIdentity(request, "messageId");
        if (messageId instanceof Response) return messageId;
        const requestId = bodyIdentity(body, "requestId");
        if (requestId instanceof Response) return requestId;
        return run(() => deps.chatService.sendNow(id, messageId, requestId, context, operationReceipt));
      }),
    },
    [p("/api/chat/conversations/:conversationId/permissions/:interactionId")]: {
      POST: async (request: RouteRequest) => chatMutation(request, ["requestId", "outcome", "choiceId"], async (id, body) => {
        const interactionId = routeIdentity(request, "interactionId");
        const requestId = bodyIdentity(body, "requestId");
        if (interactionId instanceof Response) return interactionId;
        if (requestId instanceof Response) return requestId;
        const outcomes = new Set<PermissionOutcome>(["approved-once", "approved-session", "rejected"]);
        if (typeof body.outcome !== "string" || !outcomes.has(body.outcome as PermissionOutcome)) return chatError(400, "invalid permission outcome");
        if (body.choiceId !== undefined && (typeof body.choiceId !== "string" || !body.choiceId || Buffer.byteLength(body.choiceId) > 128)) return chatError(400, "invalid permission choice");
        return run(() => deps.chatService.respondPermission(id, interactionId, requestId, body.outcome as PermissionOutcome, body.choiceId as string | undefined));
      }),
    },
    [p("/api/chat/conversations/:conversationId/tasks/:taskId/stop")]: {
      POST: async (request: RouteRequest) => chatMutation(request, ["requestId"], async (id, body) => {
        const taskId = routeIdentity(request, "taskId");
        const requestId = bodyIdentity(body, "requestId");
        if (taskId instanceof Response) return taskId;
        if (requestId instanceof Response) return requestId;
        return run(() => deps.chatService.stopTask(id, taskId, requestId));
      }),
    },
    [p("/api/chat/conversations/:conversationId/background")]: {
      POST: async (request: RouteRequest) => chatMutation(request, ["requestId"], async (id, body) => {
        const requestId = bodyIdentity(body, "requestId");
        if (requestId instanceof Response) return requestId;
        if (!deps.chatService.backgroundBlockingWork) return chatError(409, "Backgrounding is not supported");
        return run(() => deps.chatService.backgroundBlockingWork!(id, requestId));
      }),
    },
    [p("/api/chat/conversations/:conversationId/aside")]: {
      POST: async (request: RouteRequest) => chatMutation(request, ["requestId", "question"], async (id, body) => {
        const requestId = bodyIdentity(body, "requestId");
        if (requestId instanceof Response) return requestId;
        if (typeof body.question !== "string" || !body.question.trim() || Buffer.byteLength(body.question) > 16_384) return chatError(400, "question must contain 1–16384 bytes");
        if (!deps.chatService.generate) return chatError(409, "Side answers are not supported by this agent");
        return run(() => deps.chatService.generate!(id, requestId, body.question as string));
      }),
    },
    [p("/api/chat/conversations/:conversationId/wakeups/:wakeupId/cancel")]: {
      POST: async (request: RouteRequest) => chatMutation(request, ["requestId"], async (id, body) => {
        const wakeupId = routeIdentity(request, "wakeupId");
        const requestId = bodyIdentity(body, "requestId");
        if (wakeupId instanceof Response) return wakeupId;
        if (requestId instanceof Response) return requestId;
        return run(() => deps.chatService.cancelWakeup(id, wakeupId, requestId));
      }),
    },
    [p("/api/chat/conversations/:conversationId/release")]: {
      POST: async (request: RouteRequest) => chatMutation(request, ["requestId"], async (id, body) => {
        const requestId = bodyIdentity(body, "requestId");
        if (requestId instanceof Response) return requestId;
        return run(() => deps.chatService.release(id, requestId));
      }),
    },
    // The output a shell task has written so far, as a bounded tail. A read
    // (no CSRF gate) that names only the task: the child reads the path the
    // agent reported for it, never one the client supplies. 404 until the
    // agent has named where the output goes.
    [p("/api/chat/conversations/:conversationId/tasks/:taskId/output")]: {
      GET: async (request: RouteRequest) => {
        const rejected = authenticated(request);
        if (rejected) return rejected;
        const id = routeIdentity(request, "conversationId");
        if (id instanceof Response) return id;
        const taskId = routeIdentity(request, "taskId");
        if (taskId instanceof Response) return taskId;
        const rawTail = new URL(request.url).searchParams.get("tail");
        const tail = rawTail === null ? TASK_OUTPUT_TAIL_DEFAULT_BYTES : Number(rawTail);
        if (!Number.isInteger(tail) || tail < 1) return chatError(400, "invalid tail");
        const tailBytes = Math.min(tail, TASK_OUTPUT_TAIL_MAX_BYTES);
        try {
          const output = await deps.chatService.taskOutput(id, taskId, { tailBytes });
          return output ? Response.json(output, { headers: { "cache-control": "no-store" } }) : chatError(404, "task output is not available");
        } catch (error) {
          return normalizedChatError(error);
        }
      },
    },
    [p("/api/chat/conversations/:conversationId/questions/:interactionId")]: {
      POST: async (request: RouteRequest) => chatMutation(request, ["requestId", "outcome"], async (id, body) => {
        const interactionId = routeIdentity(request, "interactionId");
        const requestId = bodyIdentity(body, "requestId");
        if (interactionId instanceof Response) return interactionId;
        if (requestId instanceof Response) return requestId;
        const outcome = parseQuestionMutationOutcome(body.outcome);
        if (outcome instanceof Response) return outcome;
        return run(() => deps.chatService.respondQuestion(id, interactionId, requestId, outcome));
      }),
    },
  };

  async function chatMutation(
    request: RouteRequest,
    keys: string[],
    operation: (id: string, body: Record<string, unknown>, context?: ChatActionContext, operationReceipt?: string) => Promise<Response>,
  ): Promise<Response> {
    const rejected = mutationGate(request);
    if (rejected) return rejected;
    const id = routeIdentity(request, "conversationId");
    if (id instanceof Response) return id;
    let context: ChatActionContext | undefined;
    let body: Record<string, unknown> | Response;
    try {
      body = await parseJsonObject(request, keys, text => {
        const envelope = request.headers.get(CHILD_POLICY_HEADER);
        if (envelope === null) return;
        if (!deps.childPolicy) throw new Error("Hub policy trust unavailable");
        const policy = deps.childPolicy.verify({ method: request.method, pathname: new URL(request.url).pathname, body: text }, envelope);
        context = { receiptScope: policy.principal, automaticBackground: policy.unavailable ? "unavailable" : policy.autoBackgroundOnSteer ? "on" : "off" };
      });
    } catch { return chatError(403, "invalid Hub chat policy"); }
    if (body instanceof Response) return body;
    // This is an untrusted operation identifier, not a verified principal or
    // policy. It never creates ChatActionContext and cannot enable automation.
    const token = !context && isChildPolicyAction(request.method, new URL(request.url).pathname, deps.basePath ?? "/")
      ? request.headers.get(CHAT_OPERATION_RECEIPT_HEADER) : null;
    if (token !== null && !validChatOperationReceipt(token)) return chatError(400, "invalid operation receipt identifier");
    return operation(id, body, context, token ?? undefined);
  }
}

async function parseJsonObject(request: Request, allowedKeys: string[], onText?: (text: string) => void, maxBytes = CHAT_BODY_BYTES): Promise<Record<string, unknown> | Response> {
  if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) {
    return chatError(415, "content-type must be application/json");
  }
  let text: string;
  const reader = request.body?.getReader();
  try {
    text = "";
    let bytes = 0;
    const decoder = new TextDecoder();
    if (reader) for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > maxBytes) return chatError(413, "request body is too large");
      text += decoder.decode(chunk.value, { stream: true });
    }
    text += decoder.decode();
  } catch { return chatError(400, "invalid request body"); }
  finally { if (reader) void reader.cancel().catch(() => undefined); }
  onText?.(text);
  let value: unknown;
  try { value = text ? JSON.parse(text) : {}; } catch { return chatError(400, "invalid JSON body"); }
  if (!value || typeof value !== "object" || Array.isArray(value)) return chatError(400, "request body must be an object");
  const body = value as Record<string, unknown>;
  const unknown = Object.keys(body).find(key => !allowedKeys.includes(key));
  if (unknown) return chatError(400, `unknown request field: ${unknown}`);
  return body;
}

function routeIdentity(request: RouteRequest, name: string): string | Response {
  let value = request.params?.[name] ?? "";
  try { value = decodeURIComponent(value); } catch { return chatError(400, `invalid ${name}`); }
  return validIdentity(value) ? value : chatError(400, `invalid ${name}`);
}

/** The accounts change the Hub sends; null when it is not one. */
export function parseAccountChange(value: unknown): ChatAccountChange | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const text = (key: string) => typeof record[key] === "string" && (record[key] as string).length > 0 && (record[key] as string).length <= 256 ? record[key] as string : null;
  if (record.kind === "added" && Object.keys(record).length === 1) return { kind: "added" };
  if (record.kind === "removed") {
    const target = text("target");
    const credential = text("credential");
    return target && credential ? { kind: "removed", target, credential } : null;
  }
  if (record.kind === "activated") {
    const credential = text("credential");
    return credential ? { kind: "activated", credential } : null;
  }
  return null;
}

function bodyIdentity(body: Record<string, unknown>, name: string): string | Response {
  return typeof body[name] === "string" && validIdentity(body[name])
    ? body[name]
    : chatError(400, `invalid ${name}`);
}

function validIdentity(value: string): boolean {
  return value.length > 0 && value.length <= CHAT_ID_LIMIT && !/[\u0000-\u001f\u007f]/.test(value);
}

function optionalBounded(value: string | null, name: string, limit: number): string | undefined | Response {
  if (value === null) return undefined;
  return value.length > 0 && value.length <= limit && !/[\u0000-\u001f\u007f]/.test(value)
    ? value
    : chatError(400, `invalid ${name}`);
}

function parseQuestionMutationOutcome(value: unknown): QuestionOutcome | Response {
  if (!value || typeof value !== "object" || Array.isArray(value)) return chatError(400, "invalid question outcome");
  const outcome = value as Record<string, unknown>;
  if (outcome.kind === "rejected" && Object.keys(outcome).length === 1) return { kind: "rejected" };
  if (outcome.kind !== "answered" || Object.keys(outcome).some(key => key !== "kind" && key !== "answers")) {
    return chatError(400, "invalid question outcome");
  }
  if (!Array.isArray(outcome.answers) || outcome.answers.length > 32) return chatError(400, "invalid question answers");
  let bytes = 0;
  for (const answers of outcome.answers) {
    // Empty is legitimate for a question marked optional; the adapter checks
    // that against the question itself.
    if (!Array.isArray(answers) || answers.length > 32) return chatError(400, "invalid question answers");
    for (const answer of answers) {
      if (typeof answer !== "string" || !answer.trim() || answer.length > 4_096) return chatError(400, "invalid question answer");
      bytes += Buffer.byteLength(answer);
    }
  }
  if (bytes > CHAT_PROMPT_BYTES) return chatError(413, "question answers are too large");
  return { kind: "answered", answers: outcome.answers as string[][] };
}

function parseModelSelection(value: unknown): ModelSelection | undefined | Response {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) return chatError(400, "invalid model selection");
  const selection = value as Record<string, unknown>;
  if (Object.keys(selection).length !== 2 || !("providerId" in selection) || !("modelId" in selection)) {
    return chatError(400, "invalid model selection");
  }
  const providerId = typeof selection.providerId === "string" ? selection.providerId : "";
  const modelId = typeof selection.modelId === "string" ? selection.modelId : "";
  return validIdentity(providerId) && validIdentity(modelId)
    ? { providerId, modelId }
    : chatError(400, "invalid model selection");
}

// One rule for both named selections, but each rejection names its own field —
// a client sent "invalid mode selection" for a malformed variant would debug
// the wrong key.
// Strict per-entry validation: references only (never bytes), a bounded
// display name, and one of the four supported image types. Unknown keys on
// an entry are rejected like unknown top-level keys.
function parsePromptAttachments(value: unknown): MessageAttachment[] | undefined | Response {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return chatError(400, "attachments must be an array");
  if (value.length > CHAT_ATTACHMENTS_PER_MESSAGE) {
    return chatError(400, `attachments are limited to ${CHAT_ATTACHMENTS_PER_MESSAGE} per message`);
  }
  const attachments: MessageAttachment[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return chatError(400, "invalid attachment");
    const record = entry as Record<string, unknown>;
    const keys = Object.keys(record);
    if (keys.length > 3 || keys.some(key => key !== "id" && key !== "name" && key !== "mimeType")) {
      return chatError(400, "invalid attachment");
    }
    if (typeof record.id !== "string" || !validIdentity(record.id)) return chatError(400, "invalid attachment id");
    if (typeof record.name !== "string" || record.name.trim() === "" || Buffer.byteLength(record.name) > CHAT_ATTACHMENT_NAME_BYTES) {
      return chatError(400, "invalid attachment name");
    }
    if (typeof record.mimeType !== "string" || !(CHAT_ATTACHMENT_MIME_TYPES as readonly string[]).includes(record.mimeType)) {
      return chatError(400, "invalid attachment type");
    }
    attachments.push({ id: record.id, name: record.name, mimeType: record.mimeType });
  }
  return attachments.length > 0 ? attachments : undefined;
}

function parseNameSelection(value: unknown, noun: "mode" | "variant"): string | undefined | Response {
  if (value === undefined) return undefined;
  return typeof value === "string" && validIdentity(value)
    ? value
    : chatError(400, `invalid ${noun} selection`);
}

function normalizedChatError(error: unknown): Response {
  if (error instanceof WorkerEvidenceError) return chatError(error.code === "capacity" ? 507 : 503, error.message);
  if (error instanceof SideGenerationUnsupportedError) return chatError(409, error.message);
  if (error instanceof ConversationNotFoundError) return chatError(404, "conversation not found");
  if (error instanceof HistoryChangedError) return chatError(409, error.message);
  if (error instanceof UnknownAgentError) return chatError(404, error.message);
  if (error instanceof QueuedMessageNotHeldError) return chatError(409, error.message);
  // Its own code: the client says "too late" rather than "not held" (D7).
  if (error instanceof SteerAlreadyDeliveredError) return chatError(409, error.message, "steer-already-delivered");
  if (error instanceof SteerWithdrawalUnconfirmedError) return chatError(409, error.message, "steer-withdrawal-unconfirmed");
  if (error instanceof SteeringUnsupportedError) return chatError(409, error.message);
  // A definite refusal carries the agent's reason; the client restores the draft.
  if (error instanceof SteerRefusedError) return chatError(409, error.message, "steer-refused");
  if (error instanceof AgentLoginRequiredError) return chatError(409, error.message, "agent-login-required");
  if (error instanceof SendNowUnsupportedError) return chatError(409, error.message);
  if (error instanceof SendNowUnavailableError) return chatError(409, error.message);
  if (error instanceof CommandSteeringError) return chatError(409, error.message);
  if (error instanceof ChatQueueFullError) return chatError(429, error.message);
  if (error instanceof InteractionConflictError) return chatError(409, error.message);
  if (error instanceof ConversationRenameUnsupportedError) return chatError(409, error.message);
  if (error instanceof ReversibleHistoryUnsupportedError) return chatError(409, error.message);
  if (error instanceof UsageUnsupportedError) return chatError(409, error.message);
  if (error instanceof ReversibleHistoryTargetError) return chatError(409, error.message);
  if (error instanceof InvalidQuestionAnswerError) return chatError(400, error.message);
  if (error instanceof BackgroundTaskUnavailableError) return chatError(409, error.message);
  if (error instanceof OperationOutcomeUnknownError) return chatError(409, error.message, "operation_outcome_unknown");
  if (error instanceof ReleaseUnavailableError) return chatError(409, error.message);
  if (error instanceof ScheduledWakeupUnavailableError) return chatError(409, error.message);
  if (error instanceof ScheduledWakeupsUnsupportedError) return chatError(409, error.message);
  if (error instanceof InvalidConversationTitleError) return chatError(400, error.message);
  if (error instanceof InvalidModelSelectionError) return chatError(400, error.message);
  if (error instanceof InvalidModeSelectionError) return chatError(400, error.message);
  if (error instanceof InvalidPermissionChoiceError) return chatError(400, error.message);
  if (error instanceof InvalidVariantSelectionError) return chatError(400, error.message);
  if (error instanceof ChatUnavailableError) return chatError(503, "chat is unavailable");
  if (error instanceof AttachmentStoreError) {
    return chatError(error.reason === "too-large" ? 413 : 415, error.message);
  }
  if (error instanceof UnknownAttachmentError) return chatError(400, error.message);
  if (error instanceof CommandAttachmentsError) return chatError(400, error.message);
  if (error instanceof Error && /invalid history cursor/.test(error.message)) return chatError(400, "invalid cursor");
  return chatError(500, "chat operation failed");
}

function nextChatEvent<T>(
  pending: Promise<IteratorResult<T>>,
  milliseconds: number,
): Promise<IteratorResult<T> | "keepalive"> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve("keepalive"), milliseconds);
    void pending.then(value => {
      clearTimeout(timer);
      resolve(value);
    }, error => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

function chatError(status: number, error: string, code?: string): Response {
  return Response.json({ error, ...(code ? { code } : {}) }, { status, headers: { "cache-control": "no-store" } });
}

function parseDelivery(value: unknown): MessageDelivery | undefined | Response {
  if (value === undefined) return undefined;
  return value === "steer" || value === "queue" ? value : chatError(400, "delivery must be steer or queue");
}

function buildProdRoutes(deps: ProdRouteDeps, p: (path: string) => string) {
  const { debug, getMetricsSnapshot } = deps;
  return {
    [p("/debug/metrics")]: {
      GET: () => {
        if (!debug) {
          return new Response("Not found", { status: 404 });
        }
        return Response.json(getMetricsSnapshot());
      },
    },
  };
}

function buildE2ERoutes(deps: E2ERouteDeps, p: (path: string) => string) {
  const { getSession, handleE2EReset, handleE2EPersonalState, handleE2EChat } = deps;
  return {
    [p("/__e2e/terminal-token")]: {
      // Tests don't see the URL token (the e2e server doesn't print it to
      // stdout the way cli.ts does), so this exposes it directly. Localhost-
      // only by Bun.serve's hostname binding; not a real auth bypass — only
      // present in the e2e build.
      GET: () => {
        return Response.json({
          token: deps.getWorkspaceCredential(),
          enabled: getSession().isTerminalEnabled(),
        });
      },
    },
    [p("/__e2e/reset")]: {
      POST: (request: Request) => handleE2EReset(request),
    },
    [p("/__e2e/chat")]: {
      POST: (request: Request) => handleE2EChat(request),
    },
    [p("/api/personal-state")]: {
      GET: (request: Request) => handleE2EPersonalState(request),
      PATCH: (request: Request) => handleE2EPersonalState(request),
    },
  };
}

// ---------------------------------------------------------------------------
// Catch-all fetch fallback — the request paths Bun's static route table can't
// express: the WebSocket upgrade (needs the live server handle), /api/auth
// (sets a cookie from the session's rotating token), and the terminal
// sessions inventory. Previously duplicated near-verbatim between cli.ts and
// tests/e2e/server.ts; this builder is the single source of truth.

type TerminalServerInstance = ReturnType<typeof createTerminalServer>;

// Structural subset of Bun.Server the fallback needs: just `upgrade` for
// the WebSocket handshake. The Origin allowlist deliberately does NOT see
// the server handle — it compares against the request's Host header, so it
// keeps working when the browser reaches uatu through a mapped port.
export type FetchFallbackServer = {
  upgrade(request: Request, options?: { data?: unknown }): boolean;
};

export type FetchFallbackDeps = {
  // Nullable: the PTY backend may be unavailable (old Bun, Windows).
  getTerminalServer: () => TerminalServerInstance | null;
  getTerminalToken: () => string;
  navigationFetch: (request: Request) => Promise<Response>;
  // Normalized base-path prefix. Requests outside it are 404'd here — a
  // prefixed server does not answer at its internal root-relative paths —
  // and handlers below see the stripped, root-relative pathname.
  basePath?: string;
};

export function buildFetchFallback(deps: FetchFallbackDeps) {
  const handleTerminalUpgrade = (
    request: Request,
    requestUrl: URL,
    srv: FetchFallbackServer,
  ): Response | undefined => {
    const terminalServer = deps.getTerminalServer();
    if (!terminalServer) {
      return new Response("terminal disabled", { status: 503 });
    }
    // Accept either the URL token (first-visit path) or the Host-port-scoped
    // auth cookie (PWA / subsequent visits). PWA installs share cookies with
    // the browser session that minted them, so a user who visited /?t=<token>
    // once before installing keeps working — no re-auth needed.
    if (!hasValidTerminalCredentials(request, requestUrl, deps.getTerminalToken())) {
      return new Response("unauthorized", { status: 401 });
    }
    const origin = request.headers.get("Origin");
    if (!isAllowedOrigin(origin, requestUrl)) {
      return new Response("forbidden origin", { status: 403 });
    }
    const sessionId = requestUrl.searchParams.get("sessionId") ?? "";
    const takeover = requestUrl.searchParams.get("takeover") === "1";
    const result = terminalServer.prepareSession(sessionId, { takeover });
    if (result.kind === "invalid") {
      return new Response("invalid or missing sessionId", { status: 400 });
    }
    if (result.kind === "unknown") {
      return new Response("unknown sessionId", { status: 404 });
    }
    if (result.kind === "collision") {
      return new Response("sessionId in use", { status: 409 });
    }
    const upgraded = srv.upgrade(request, { data: { sessionId, takeover } });
    if (!upgraded) {
      return new Response("upgrade failed", { status: 500 });
    }
    // Bun docs: when `upgrade()` succeeds, return `undefined` so the runtime
    // doesn't race a stub response against the WebSocket handshake.
    return undefined;
  };

  // POST /api/auth { token } — validate the token and set a same-origin
  // HttpOnly cookie. The cookie is what makes the PWA install path work:
  // `start_url` is "/" with no query, so without persisted credentials a
  // freshly-launched PWA window has nothing to authenticate with. The
  // cookie is HttpOnly (no JS access — token can't be exfiltrated by an
  // XSS in any sibling document) and SameSite=Strict (no cross-site
  // request can carry it).
  const handleAuth = async (request: Request, requestUrl: URL): Promise<Response> => {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: "invalid JSON body" }, { status: 400 });
    }
    const provided = (body as { token?: unknown } | null)?.token;
    if (typeof provided !== "string" || provided.length === 0) {
      return Response.json({ error: "missing token" }, { status: 400 });
    }
    if (!constantTimeEqual(provided, deps.getTerminalToken())) {
      return Response.json({ error: "invalid token" }, { status: 401 });
    }
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: {
        "content-type": "application/json",
        // Named for the request's Host port so instances on different host
        // ports keep independent credentials (see terminalCookieName), and
        // Path-scoped to the base path so sessions sharing an origin behind
        // the hub keep independent credentials too.
        "set-cookie": formatTerminalCookie(provided, requestUrl, basePath),
      },
    });
  };

  const basePath = deps.basePath ?? "/";

  return (request: Request, srv: FetchFallbackServer): Response | Promise<Response> | undefined => {
    const requestUrl = new URL(request.url);
    // Handlers below match on root-relative paths, so strip the base-path
    // prefix once here. Outside the prefix there is nothing to serve: the
    // static route table is prefixed too, so an unprefixed /api/* request
    // lands here and must 404 rather than leak the internal route surface.
    const stripped = stripBasePath(requestUrl.pathname, basePath);
    if (stripped === null) {
      return new Response("Not Found", { status: 404 });
    }
    if (stripped !== requestUrl.pathname) {
      requestUrl.pathname = stripped;
    }
    if (requestUrl.pathname === "/api/terminal") {
      return handleTerminalUpgrade(request, requestUrl, srv);
    }
    if (requestUrl.pathname === "/api/auth" && request.method === "POST") {
      return handleAuth(request, requestUrl);
    }
    if (requestUrl.pathname === "/api/auth" && request.method === "GET") {
      return authProbeResponse(request, requestUrl, deps.getTerminalToken());
    }
    const sessionsResponse = handleTerminalSessionsRoute(
      request,
      requestUrl,
      deps.getTerminalServer(),
      deps.getTerminalToken,
    );
    if (sessionsResponse) {
      return sessionsResponse;
    }
    return deps.navigationFetch(request);
  };
}
