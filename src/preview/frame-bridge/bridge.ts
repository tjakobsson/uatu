// The frame bridge: bundled into `bridge.js` (server/html-view-bridge.ts) and
// injected first into every HTML page the token route serves, with the
// response's CSP nonce so it also runs where page scripts are disabled.
//
// It talks to the hosting Uatu page only through `postMessage`. The frame's
// origin is opaque, so messages go to `parent` with target origin "*", and
// commands are accepted only from `parent`, only when they validate
// (protocol.ts), and only when they carry this document's load id, which the
// bridge announces in `ready` (a `probe`, which asks only that, answers
// whatever load id it carries). On pagehide it says `unload`, so the host
// stops sending before the frame shows whatever comes next. The page's own scripts share this realm and can forge frame
// messages; the host validates them, and the worst outcome is a wrong quote
// the user reviews (design D4).
//
// Extension points: COMMANDS takes one handler per command kind (the render
// operations of design D7 live in render-ops.ts), and the setup section
// their listeners.

import { pageResourcePath, renderPagePath } from "../../shared/render-wrapper-url";
import { installWrapperFragmentClicks } from "./actions";
import { BRIDGE_LIMITS, envelope, envelopeLoad, newLoadId, parseHostCommand, type BridgeElement, type FrameMessage, type HostCommand } from "./protocol";
import { startPicker, type Picker } from "./picker";
import { createRenderOps } from "./render-ops";
import { describeElement, elementPath, readSelection } from "./selection";
import { createViolationFilter, summarizeViolation } from "./violations";

const SELECTION_DEBOUNCE_MS = 200;
const SCROLL_DEBOUNCE_MS = 150;
const RESOURCES_DEBOUNCE_MS = 100;

(() => {
  installWrapperFragmentClicks(window);
  const host = window.parent;
  // Opened in its own tab: nobody to talk to.
  if (!host || host === window) return;

  // This document load's id: the host's commands must carry it.
  const load = newLoadId();
  const send = (message: FrameMessage) => host.postMessage(envelope(message, load), "*");
  // The host binds to this load at `ready`: anything earlier (a CSP report
  // while the head parses) is held until `ready` has gone out.
  let early: FrameMessage[] | null = [];
  const post = (message: FrameMessage) => {
    if (message.kind === "ready" && early) {
      send(message);
      for (const held of early) send(held);
      early = null;
    } else if (early) early.push(message);
    else send(message);
  };

  // An element or selection report names the page it comes from, which a
  // followed link may have changed from the file the host opened.
  const withPagePath = <T extends BridgeElement | null>(element: T): T => {
    const path = element && renderPagePath(window.location.href);
    return path ? { ...element, path } : element;
  };

  const debounce = (fn: () => void, ms: number) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return () => {
      clearTimeout(timer);
      timer = setTimeout(fn, ms);
    };
  };

  // Scroll restore. A restore before `load` is applied again at `load`,
  // when images and fonts have settled the page height.
  let pendingRestore: number | null = null;
  const applyRestore = (y: number) => window.scrollTo(0, y);
  window.addEventListener("load", () => {
    if (pendingRestore !== null) applyRestore(pendingRestore);
    pendingRestore = null;
  });

  // The element picker. Its marked set lives here, and every change reports
  // the whole set; the host adds it only when the user confirms, then turns
  // the picker off.
  let picker: Picker | null = null;
  const stopPicker = () => {
    picker?.stop();
    picker = null;
  };

  // Render operations for an agent's render page; refs live for this load.
  const renderOps = createRenderOps(window);

  // Selection reports. Each reported selection gets an id and its range is
  // kept; a clear-selection names the id its quote came from, and clears only
  // while that range is still the page's selection, so one the user made
  // after the report (its own report not yet sent) is kept.
  let reportedSelection: { id: number; range: Range } | null = null;
  let nextSelectionId = 0;
  const currentRange = (): Range | null => {
    const selection = document.getSelection();
    return selection && selection.rangeCount > 0 && !selection.isCollapsed ? selection.getRangeAt(0) : null;
  };
  const sameRange = (a: Range, b: Range) => a.startContainer === b.startContainer && a.startOffset === b.startOffset
    && a.endContainer === b.endContainer && a.endOffset === b.endOffset;
  const reportSelection = (requestId: number | null) => {
    const selection = withPagePath(readSelection(document.getSelection()));
    const range = selection ? currentRange() : null;
    if (!selection || !range) {
      reportedSelection = null;
      post({ kind: "selection", requestId, selection: null });
      return;
    }
    // The same selection reported again keeps its id.
    if (!reportedSelection || !sameRange(reportedSelection.range, range)) {
      nextSelectionId = (nextSelectionId + 1) % (BRIDGE_LIMITS.requestId + 1);
      reportedSelection = { id: nextSelectionId, range: range.cloneRange() };
    }
    post({ kind: "selection", requestId, selection: { ...selection, id: reportedSelection.id } });
  };
  const clearReportedSelection = (id: number) => {
    const range = currentRange();
    if (!reportedSelection || reportedSelection.id !== id || !range || !sameRange(range, reportedSelection.range)) return;
    reportedSelection = null;
    document.getSelection()?.removeAllRanges();
  };

  const COMMANDS: { [K in HostCommand["kind"]]: (command: Extract<HostCommand, { kind: K }>) => void } = {
    "get-selection": command => reportSelection(command.requestId),
    "clear-selection": command => clearReportedSelection(command.id),
    "restore-scroll": command => {
      applyRestore(command.y);
      if (document.readyState !== "complete") pendingRestore = command.y;
    },
    picker: command => {
      if (!command.on) {
        stopPicker();
        return;
      }
      if (picker) return;
      picker = startPicker({
        window,
        root: null,
        label: element => elementPath(element),
        onChange: (marked, limited) => {
          post({ kind: "marks", elements: marked.map(element => withPagePath(describeElement(element))), limited });
        },
        onCancel: () => {
          stopPicker();
          post({ kind: "pick-cancel" });
        },
      });
    },
    "picker-clear": () => picker?.clear(),
    probe: command => post({ kind: "present", requestId: command.requestId }),
    render: command => {
      void renderOps.run(command).then(result => post({ kind: "render-result", requestId: command.requestId, result }));
    },
  };

  window.addEventListener("message", event => {
    if (event.source !== host) return;
    const command = parseHostCommand(event.data);
    if (!command || (command.kind !== "probe" && envelopeLoad(event.data) !== load)) return;
    (COMMANDS[command.kind] as (command: HostCommand) => void)(command);
  });

  document.addEventListener("selectionchange", debounce(() => reportSelection(null), SELECTION_DEBOUNCE_MS));

  let lastScrollY = -1;
  window.addEventListener("scroll", debounce(() => {
    const y = Math.max(0, Math.round(window.scrollY));
    if (y === lastScrollY) return;
    lastScrollY = y;
    post({ kind: "scroll", y });
  }, SCROLL_DEBOUNCE_MS), { passive: true });

  // The workspace files this load fetched from its own token path, so the
  // host reloads the page when one of them changes on disk.
  const resources = new Set<string>();
  const sendResources = () => {
    const page = renderPagePath(window.location.href);
    post({ kind: "resources", paths: [...resources], ...(page ? { page } : {}) });
  };
  const postResources = debounce(sendResources, RESOURCES_DEBOUNCE_MS);
  const noteResources = (entries: PerformanceEntryList) => {
    const before = resources.size;
    for (const entry of entries) {
      if (resources.size >= BRIDGE_LIMITS.resources) break;
      const path = pageResourcePath(window.location.href, entry.name);
      if (path) resources.add(path);
    }
    if (resources.size !== before) postResources();
  };
  if (typeof PerformanceObserver === "function") {
    try {
      new PerformanceObserver(list => noteResources(list.getEntries())).observe({ type: "resource", buffered: true });
    } catch {
      noteResources(performance.getEntriesByType("resource"));
    }
  }
  // Once per load even when it fetched nothing, so the host learns which
  // page is shown (a page reached by a link is watched for edits too).
  postResources();

  const passViolation = createViolationFilter();
  document.addEventListener("securitypolicyviolation", event => {
    const violation = summarizeViolation(event);
    if (passViolation(violation)) post({ kind: "csp-violation", violation });
  });

  // Ctrl/⌘+F stays in the frame while focus is there: the host's find
  // shortcut never sees it. Claim it and let the host route it.
  // Ctrl+F on a Mac is the page's own (forward-char), as in the host.
  const mac = /^mac/i.test(navigator.platform ?? "");
  document.addEventListener("keydown", event => {
    if (event.altKey || event.key.toLowerCase() !== "f" || event.ctrlKey === event.metaKey || (mac && event.ctrlKey)) return;
    event.preventDefault();
    post({ kind: "find", ctrl: event.ctrlKey, meta: event.metaKey, shift: event.shiftKey });
  }, true);

  window.addEventListener("pagehide", () => post({ kind: "unload" }));
  // A document restored from the back/forward cache is back in the frame:
  // restored (not ready: no frame load event pairs with a restore), then
  // which page it is (the host may have heard from another page meanwhile),
  // not waiting for a fetch that may never come.
  window.addEventListener("pageshow", event => {
    if (!event.persisted) return;
    post({ kind: "restored" });
    sendResources();
  });

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => post({ kind: "ready" }), { once: true });
  } else {
    post({ kind: "ready" });
  }
})();
