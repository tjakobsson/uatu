// The Uatu page's side of the frame bridge (see bridge.ts and protocol.ts).
//
// A message is accepted only when it comes from the connected iframe's own
// window, with the opaque origin a sandboxed frame has, and its payload
// validates. Anything else, including a forged or oversized message from any
// other window, is ignored. Commands go to the frame with target origin "*",
// since its opaque origin cannot be named; they carry nothing sensitive.

import {
  BRIDGE_LIMITS,
  envelope,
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
  // A selection change; null when the selection collapsed.
  onSelection?: (selection: BridgeSelection | null) => void;
  // The page's scroll position after scrolling settled.
  onScroll?: (y: number) => void;
  // A resource or script the page's CSP blocked (distinct, capped per load).
  onCspViolation?: (violation: BridgeViolation) => void;
  // The element picker chose an element (`confirm`: clicked, not tapped).
  onPick?: (element: BridgeElement, confirm: boolean) => void;
  // The picker was cancelled inside the page (Escape).
  onPickCancel?: () => void;
  // The workspace files this page load has loaded so far (cumulative), and
  // the workspace path of the page that loaded them, when it reports one.
  onResources?: (paths: string[], page: string | null) => void;
};

export type FrameBridgeConnection = {
  // Asks the frame for its current selection; null on no selection or no
  // answer within the timeout.
  requestSelection(timeoutMs?: number): Promise<BridgeSelection | null>;
  restoreScroll(y: number): void;
  // Turns the page's element picker on or off.
  setPicker(on: boolean): void;
  // Runs one render operation in the page (design D7). Settles with the
  // page's answer, or an error result when none arrives within the timeout
  // or the connection is disposed.
  render<K extends RenderOp>(op: K, args: RenderArgs[K], timeoutMs?: number): Promise<RenderFrameResult>;
  // Stops listening and settles pending requests with null.
  dispose(): void;
};

// Connects to the bridge in `iframe`. Survives the frame's reloads: messages
// are matched against its current `contentWindow`.
export function connectFrameBridge(
  iframe: HTMLIFrameElement,
  handlers: FrameBridgeHandlers,
  options: { window?: Window } = {},
): FrameBridgeConnection {
  const target = options.window ?? window;
  const pending = new Map<number, { resolve: (selection: BridgeSelection | null) => void; timer: ReturnType<typeof setTimeout> }>();
  let nextRequestId = 1;
  const renders = new Map<number, { resolve: (result: RenderFrameResult) => void; timer: ReturnType<typeof setTimeout> }>();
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

  const send = (command: HostCommand) => iframe.contentWindow?.postMessage(envelope(command), "*");

  const listener = (event: MessageEvent) => {
    const message = acceptFrameMessage(event, iframe.contentWindow);
    if (!message) return;
    switch (message.kind) {
      case "ready":
        handlers.onReady?.();
        break;
      case "selection":
        if (message.requestId !== null) settle(message.requestId, message.selection);
        else handlers.onSelection?.(message.selection);
        break;
      case "scroll":
        handlers.onScroll?.(message.y);
        break;
      case "csp-violation":
        handlers.onCspViolation?.(message.violation);
        break;
      case "pick":
        handlers.onPick?.(message.element, message.confirm);
        break;
      case "pick-cancel":
        handlers.onPickCancel?.();
        break;
      case "render-result":
        settleRender(message.requestId, message.result);
        break;
      case "resources":
        handlers.onResources?.(message.paths, message.page ?? null);
        break;
    }
  };
  target.addEventListener("message", listener);

  return {
    requestSelection(timeoutMs = SELECTION_REQUEST_TIMEOUT_MS) {
      const requestId = nextRequestId++;
      return new Promise(resolve => {
        pending.set(requestId, { resolve, timer: setTimeout(() => settle(requestId, null), timeoutMs) });
        send({ kind: "get-selection", requestId });
      });
    },
    restoreScroll(y) {
      send({ kind: "restore-scroll", y: Math.min(BRIDGE_LIMITS.scrollY, Math.max(0, Math.round(y) || 0)) });
    },
    setPicker(on) {
      send({ kind: "picker", on });
    },
    render(op, args, timeoutMs = RENDER_REQUEST_TIMEOUT_MS) {
      const requestId = nextRequestId++;
      return new Promise(resolve => {
        renders.set(requestId, {
          resolve,
          timer: setTimeout(() => settleRender(requestId, { ok: false, error: "The render page did not answer in time (it may have left the workspace or stopped responding)." }), timeoutMs),
        });
        send({ kind: "render", requestId, op, args } as HostCommand);
      });
    },
    dispose() {
      target.removeEventListener("message", listener);
      for (const requestId of [...pending.keys()]) settle(requestId, null);
      for (const requestId of [...renders.keys()]) settleRender(requestId, { ok: false, error: "The render page was closed." });
    },
  };
}
