// The Uatu page's side of the frame bridge (see bridge.ts and protocol.ts).
//
// A message is accepted only when it comes from the connected iframe's own
// window, with the opaque origin a sandboxed frame has, and its payload
// validates. Anything else, including a forged or oversized message from any
// other window, is ignored. Commands go to the frame with target origin "*",
// since its opaque origin cannot be named.
//
// The iframe's window outlives the documents shown in it, so the command
// channel is bound to one document load instead: commands go only to the
// load whose `ready` arrived last, stamped with its load id, and replies
// count only from the load a request went to. Between documents (after the
// bridge's `unload`, or a frame `load` event of a new document not yet
// matched by its `ready`) commands wait. A document restored from the
// back/forward cache says `restored` instead of `ready`: it binds the channel
// but pairs with no frame `load` event, since a restore fires none. A document that loads without the
// bridge (the page sent the frame outside the workspace) retires the
// channel: what waits or is pending fails, and later commands fail at once,
// until a bridge says `ready` again.
//
// A frame `load` event names no document, and it may come before or after
// its document's `ready`, so counting cannot tell a load left over from a
// page without the bridge from the next page's own load. Counting only
// decides when to wait; the leave itself is decided by asking: a load still
// unmatched after the grace period sends a `probe` that whichever document
// the frame shows by then answers if it has the bridge (`present`, under its
// load id, which binds the channel). Only a probe left unanswered retires it.

import {
  ANY_LOAD,
  BRIDGE_LIMITS,
  envelope,
  envelopeLoad,
  parseFrameMessage,
  type BridgeElement,
  type BridgeSelection,
  type BridgeViolation,
  type FrameMessage,
  type HostCommand,
  type RenderArgs,
  type RenderFrameResult,
  type RenderOp,
} from "./protocol";

export type { BridgeElement, BridgeLines, BridgeRect, BridgeSelection, BridgeViolation, FrameMessage, RenderFrameResult, RenderOp } from "./protocol";

export const SELECTION_REQUEST_TIMEOUT_MS = 2_000;
export const RENDER_REQUEST_TIMEOUT_MS = 25_000;
// How long a frame `load` event waits for the bridge's `ready` before the
// document counts as one without the bridge. `ready` is sent at
// DOMContentLoaded, but the browser may deliver it just after the load event;
// commands wait meanwhile, so this only delays the failure.
export const LOAD_READY_GRACE_MS = 1_000;
// How long the document shown after an unmatched load has to answer the
// probe before the channel retires. The bridge answers at once.
export const LOAD_PROBE_TIMEOUT_MS = 500;

export const RENDER_PAGE_LEFT = "The render page left the workspace; call render_open again.";
const RENDER_PAGE_NAVIGATED = "The render page moved to another page before answering.";

// The origin a sandboxed (opaque-origin) frame's messages carry.
const OPAQUE_ORIGIN = "null";

type MessageLike = { source: unknown; origin: string; data: unknown };

// The validated message, or null when `event` is not from `frameWindow` or
// does not validate.
export function acceptFrameMessage(event: MessageLike, frameWindow: unknown): FrameMessage | null {
  if (frameWindow == null || event.source !== frameWindow) return null;
  if (event.origin !== OPAQUE_ORIGIN) return null;
  return parseFrameMessage(event.data);
}

export type FrameBridgeHandlers = {
  // The bridge has loaded in a (re)loaded page: the moment to restore scroll.
  onReady?: () => void;
  // The bound document has left, before its replacement is ready.
  onUnload?: () => void;
  // A selection change; null when the selection collapsed.
  onSelection?: (selection: BridgeSelection | null) => void;
  // The page's scroll position after scrolling settled.
  onScroll?: (y: number) => void;
  // A resource or script the page's CSP blocked (distinct, capped per load).
  onCspViolation?: (violation: BridgeViolation) => void;
  // The element picker's marked set changed (all its elements, in document
  // order; `limited`: an addition was left out at the set's limit).
  onMarks?: (elements: BridgeElement[], limited: boolean) => void;
  // The picker was cancelled inside the page (Escape).
  onPickCancel?: () => void;
  // Ctrl/⌘+F (with ⇧ for project search) was pressed inside the page.
  onFind?: (keys: { ctrl: boolean; meta: boolean; shift: boolean }) => void;
  // The workspace files this page load has loaded so far (cumulative), and
  // the workspace path of the page that loaded them, when it reports one.
  onResources?: (paths: string[], page: string | null) => void;
  // A document without the bridge loaded in the frame: the channel retired.
  onLeave?: () => void;
};

export type FrameBridgeConnection = {
  // False between documents, including while probing an unpaired frame load.
  isBound(): boolean;
  // Asks the frame for its current selection; null on no selection or no
  // answer within the timeout.
  requestSelection(timeoutMs?: number): Promise<BridgeSelection | null>;
  restoreScroll(y: number): void;
  // Clears the text selection of the page the channel is bound to, if it is
  // still the one the frame reported as `id`; nothing between documents,
  // whose next page has no selection to clear.
  clearSelection(id: number): void;
  // Turns the page's element picker on or off (off forgets its marks).
  setPicker(on: boolean): void;
  // Empties the picker's marked set, leaving it on.
  clearPicker(): void;
  // Runs one render operation in the page (design D7). Settles with the
  // page's answer, or an error result when none arrives within the timeout,
  // the page moves on or leaves the workspace first, or the connection is
  // disposed.
  render<K extends RenderOp>(op: K, args: RenderArgs[K], timeoutMs?: number): Promise<RenderFrameResult>;
  // The host is loading a page into the frame itself: a retired channel
  // takes commands again, and a load without the bridge leaves once more.
  expectLoad(): void;
  // Stops listening and settles pending requests with null.
  dispose(): void;
};

// Connects to the bridge in `iframe`. Survives the frame's reloads: each
// document load that starts the bridge binds the channel anew.
export function connectFrameBridge(
  iframe: HTMLIFrameElement,
  handlers: FrameBridgeHandlers,
  options: { window?: Window } = {},
): FrameBridgeConnection {
  const target = options.window ?? window;
  let nextRequestId = 1;
  // `load`: the load id the request went to, or null while it waits.
  const pending = new Map<number, { resolve: (selection: BridgeSelection | null) => void; timer: ReturnType<typeof setTimeout>; load: string | null }>();
  const renders = new Map<number, { resolve: (result: RenderFrameResult) => void; timer: ReturnType<typeof setTimeout>; load: string | null }>();
  // The load commands go to; null between documents and once retired.
  let bound: string | null = null;
  // Each document with the bridge brings one `ready` and one frame `load`
  // event, in either order: these count the ones still unpaired.
  let unpairedReadies = 0;
  let unpairedLoads = 0;
  let retired = false;
  let leaveTimer: ReturnType<typeof setTimeout> | undefined;
  // The probe asking the frame's document whether it has the bridge.
  let probe: { requestId: number; timer: ReturnType<typeof setTimeout> } | undefined;
  // Commands waiting for the next load's `ready`, with their request ids.
  let waiting: Array<{ command: HostCommand; requestId?: number }> = [];

  const settleRender = (requestId: number, result: RenderFrameResult) => {
    const request = renders.get(requestId);
    if (!request) return;
    renders.delete(requestId);
    clearTimeout(request.timer);
    request.resolve(result);
  };

  const settle = (requestId: number, selection: BridgeSelection | null) => {
    const request = pending.get(requestId);
    if (!request) return;
    pending.delete(requestId);
    clearTimeout(request.timer);
    request.resolve(selection);
  };

  // Ends every request sent to a load other than `keep`; with `keep` null,
  // every request, waiting ones included.
  const failRequests = (error: string, keep: string | null) => {
    const ends = (load: string | null) => keep === null || (load !== null && load !== keep);
    for (const [requestId, request] of [...renders]) if (ends(request.load)) settleRender(requestId, { ok: false, error });
    for (const [requestId, request] of [...pending]) if (ends(request.load)) settle(requestId, null);
  };

  const post = (command: HostCommand, load: string, requestId?: number) => {
    if (requestId !== undefined) {
      const request = renders.get(requestId) ?? pending.get(requestId);
      if (!request) return;
      request.load = load;
    }
    iframe.contentWindow?.postMessage(envelope(command, load), "*");
  };

  const send = (command: HostCommand, requestId?: number) => {
    if (bound !== null) post(command, bound, requestId);
    else if (!retired) waiting.push({ command, ...(requestId !== undefined ? { requestId } : {}) });
  };

  const cancelProbe = () => {
    clearTimeout(probe?.timer);
    probe = undefined;
  };

  const retire = () => {
    clearTimeout(leaveTimer);
    leaveTimer = undefined;
    cancelProbe();
    bound = null;
    retired = true;
    unpairedReadies = 0;
    unpairedLoads = 0;
    waiting = [];
    failRequests(RENDER_PAGE_LEFT, null);
    handlers.onLeave?.();
  };

  const onReady = (load: string) => {
    if (unpairedLoads > 0) unpairedLoads -= 1;
    else unpairedReadies += 1;
    bind(load);
  };

  // A document restored from the back/forward cache brings no frame `load`
  // event, so it pairs with none. It replaced whatever loaded before it:
  // a load still unpaired (a page without the bridge) and a ready still
  // waiting for its load belong to documents no longer shown.
  const onRestored = (load: string) => {
    unpairedReadies = 0;
    unpairedLoads = 0;
    bind(load);
  };

  // `announce`: a newly started (or restored) bridge, the moment to restore
  // scroll; a probe's answer comes from a document that already said so.
  const bind = (load: string, announce = true) => {
    bound = load;
    retired = false;
    if (unpairedLoads === 0) {
      clearTimeout(leaveTimer);
      leaveTimer = undefined;
      cancelProbe();
    }
    // Requests sent to an earlier document will not be answered.
    failRequests(RENDER_PAGE_NAVIGATED, load);
    const queued = waiting;
    waiting = [];
    for (const { command, requestId } of queued) post(command, load, requestId);
    if (announce) handlers.onReady?.();
  };

  // A frame `load` event pairs with a `ready` already in, or else is a new
  // document whose bridge has not spoken yet: it gets nothing until its
  // `ready`, and with loads still unmatched after the grace period the frame
  // is asked. A load while a probe is out asks again: the probe went to the
  // document before it. The initial about:blank (no src yet) is no document
  // of the page.
  const onFrameLoad = () => {
    if (!iframe.hasAttribute("src") && !iframe.hasAttribute("srcdoc")) return;
    if (unpairedReadies > 0) {
      unpairedReadies -= 1;
      return;
    }
    unpairedLoads += 1;
    bound = null;
    if (probe) sendProbe();
    else if (leaveTimer === undefined) leaveTimer = setTimeout(probeIfUnpaired, LOAD_READY_GRACE_MS);
  };
  const probeIfUnpaired = () => {
    leaveTimer = undefined;
    if (unpairedLoads > 0 && !retired) sendProbe();
  };
  const sendProbe = () => {
    cancelProbe();
    const requestId = nextRequestId++;
    probe = {
      requestId,
      timer: setTimeout(() => {
        probe = undefined;
        if (unpairedLoads > 0 && !retired) retire();
      }, LOAD_PROBE_TIMEOUT_MS),
    };
    iframe.contentWindow?.postMessage(envelope({ kind: "probe", requestId }, ANY_LOAD), "*");
  };
  // The document shown now has the bridge: the loads still unmatched belong
  // to documents it replaced.
  const onPresent = (requestId: number, load: string) => {
    if (probe?.requestId !== requestId) return;
    cancelProbe();
    unpairedLoads = 0;
    bind(load, false);
  };

  const listener = (event: MessageEvent) => {
    const message = acceptFrameMessage(event, iframe.contentWindow);
    const load = envelopeLoad(event.data);
    if (!message || load === null) return;
    if (message.kind === "ready") {
      onReady(load);
      return;
    }
    if (message.kind === "restored") {
      onRestored(load);
      return;
    }
    if (message.kind === "present") {
      onPresent(message.requestId, load);
      return;
    }
    // An answer counts from the load its request went to.
    if (message.kind === "render-result") {
      if (renders.get(message.requestId)?.load === load) settleRender(message.requestId, message.result);
      return;
    }
    if (message.kind === "selection" && message.requestId !== null) {
      if (pending.get(message.requestId)?.load === load) settle(message.requestId, message.selection);
      return;
    }
    if (load !== bound) return;
    switch (message.kind) {
      case "unload":
        bound = null;
        handlers.onUnload?.();
        // A ready still waiting for its load belongs to a document that left
        // before its load fired (aborted, so no load event comes for it): it
        // must not pair with the next document's load.
        unpairedReadies = 0;
        break;
      case "selection":
        handlers.onSelection?.(message.selection);
        break;
      case "scroll":
        handlers.onScroll?.(message.y);
        break;
      case "csp-violation":
        handlers.onCspViolation?.(message.violation);
        break;
      case "marks":
        handlers.onMarks?.(message.elements, message.limited);
        break;
      case "pick-cancel":
        handlers.onPickCancel?.();
        break;
      case "find":
        handlers.onFind?.({ ctrl: message.ctrl, meta: message.meta, shift: message.shift });
        break;
      case "resources":
        handlers.onResources?.(message.paths, message.page ?? null);
        break;
    }
  };
  target.addEventListener("message", listener);
  iframe.addEventListener("load", onFrameLoad);

  return {
    isBound: () => bound !== null,
    requestSelection(timeoutMs = SELECTION_REQUEST_TIMEOUT_MS) {
      const requestId = nextRequestId++;
      return new Promise(resolve => {
        if (retired) return resolve(null);
        pending.set(requestId, { resolve, timer: setTimeout(() => settle(requestId, null), timeoutMs), load: null });
        send({ kind: "get-selection", requestId }, requestId);
      });
    },
    clearSelection(id) {
      if (bound !== null) post({ kind: "clear-selection", id }, bound);
    },
    restoreScroll(y) {
      send({ kind: "restore-scroll", y: Math.min(BRIDGE_LIMITS.scrollY, Math.max(0, Math.round(y) || 0)) });
    },
    setPicker(on) {
      send({ kind: "picker", on });
    },
    clearPicker() {
      send({ kind: "picker-clear" });
    },
    render(op, args, timeoutMs = RENDER_REQUEST_TIMEOUT_MS) {
      const requestId = nextRequestId++;
      return new Promise(resolve => {
        if (retired) return resolve({ ok: false, error: RENDER_PAGE_LEFT });
        renders.set(requestId, {
          resolve,
          timer: setTimeout(() => settleRender(requestId, { ok: false, error: "The render page did not answer in time (it may have stopped responding)." }), timeoutMs),
          load: null,
        });
        send({ kind: "render", requestId, op, args } as HostCommand, requestId);
      });
    },
    expectLoad() {
      retired = false;
      unpairedReadies = 0;
    },
    dispose() {
      bound = null;
      target.removeEventListener("message", listener);
      iframe.removeEventListener("load", onFrameLoad);
      clearTimeout(leaveTimer);
      cancelProbe();
      waiting = [];
      for (const requestId of [...pending.keys()]) settle(requestId, null);
      for (const requestId of [...renders.keys()]) settleRender(requestId, { ok: false, error: "The render page was closed." });
    },
  };
}
