import { describe, expect, test } from "bun:test";

import { acceptFrameMessage, connectFrameBridge } from "./host";
import { BRIDGE_CHANNEL, BRIDGE_VERSION, envelope, parseHostCommand, type HostCommand } from "./protocol";

const scroll = envelope({ kind: "scroll", y: 40 });

describe("acceptFrameMessage", () => {
  const frame = { name: "frame" };

  test("accepts a valid message from the frame's window with the opaque origin", () => {
    expect(acceptFrameMessage({ source: frame, origin: "null", data: scroll }, frame)).toEqual({ kind: "scroll", y: 40 });
  });

  test("refuses messages from any other window", () => {
    expect(acceptFrameMessage({ source: { name: "other" }, origin: "null", data: scroll }, frame)).toBeNull();
    expect(acceptFrameMessage({ source: null, origin: "null", data: scroll }, frame)).toBeNull();
    expect(acceptFrameMessage({ source: null, origin: "null", data: scroll }, null)).toBeNull();
  });

  test("refuses a frame that has navigated to a real origin", () => {
    expect(acceptFrameMessage({ source: frame, origin: "https://example.com", data: scroll }, frame)).toBeNull();
  });

  test("refuses invalid payloads from the frame itself", () => {
    expect(acceptFrameMessage({ source: frame, origin: "null", data: { channel: BRIDGE_CHANNEL, v: BRIDGE_VERSION, kind: "scroll", y: "x" } }, frame)).toBeNull();
    expect(acceptFrameMessage({ source: frame, origin: "null", data: { channel: BRIDGE_CHANNEL, v: BRIDGE_VERSION, kind: "unknown" } }, frame)).toBeNull();
  });
});

function harness() {
  const listeners = new Set<(event: MessageEvent) => void>();
  const target = {
    addEventListener: (_: string, listener: (event: MessageEvent) => void) => listeners.add(listener),
    removeEventListener: (_: string, listener: (event: MessageEvent) => void) => listeners.delete(listener),
  } as unknown as Window;
  const sent: Array<{ command: HostCommand | null; targetOrigin: string }> = [];
  const contentWindow = { postMessage: (data: unknown, targetOrigin: string) => sent.push({ command: parseHostCommand(data), targetOrigin }) };
  const iframe = { contentWindow } as unknown as HTMLIFrameElement;
  const deliver = (data: unknown, source: unknown = contentWindow, origin = "null") => {
    for (const listener of listeners) listener({ data, source, origin } as MessageEvent);
  };
  return { target, iframe, sent, deliver, listeners };
}

describe("connectFrameBridge", () => {
  test("routes accepted messages to handlers and ignores forged ones", () => {
    const { target, iframe, deliver } = harness();
    const seen: unknown[] = [];
    connectFrameBridge(iframe, {
      onReady: () => seen.push("ready"),
      onScroll: y => seen.push(["scroll", y]),
      onSelection: selection => seen.push(["selection", selection?.text ?? null]),
      onCspViolation: violation => seen.push(["csp", violation.directive]),
      onPick: (element, confirm) => seen.push(["pick", element.elementPath, confirm]),
      onPickCancel: () => seen.push("pick-cancel"),
    }, { window: target });
    deliver(envelope({ kind: "ready" }));
    deliver(scroll);
    deliver(envelope({ kind: "selection", requestId: null, selection: { text: "hi", truncated: false, elementPath: "p", lines: null, rect: null } }));
    deliver(envelope({ kind: "csp-violation", violation: { directive: "img-src", blockedUrl: "https://x/" } }));
    deliver(envelope({ kind: "pick", element: { text: "Plans", truncated: false, elementPath: "h2", lines: { start: 6, end: 6 } }, confirm: false }));
    deliver(envelope({ kind: "pick-cancel" }));
    deliver(scroll, { other: true });
    deliver({ ...scroll, y: -5 });
    deliver(envelope({ kind: "pick", element: { text: 1 }, confirm: true } as never));
    expect(seen).toEqual(["ready", ["scroll", 40], ["selection", "hi"], ["csp", "img-src"], ["pick", "h2", false], "pick-cancel"]);
  });

  test("requestSelection matches the answer by request id and times out to null", async () => {
    const { target, iframe, deliver, sent } = harness();
    const bridge = connectFrameBridge(iframe, {}, { window: target });
    const answered = bridge.requestSelection();
    expect(sent.at(-1)).toEqual({ command: { kind: "get-selection", requestId: 1 }, targetOrigin: "*" });
    deliver(envelope({ kind: "selection", requestId: 99, selection: null }));
    deliver(envelope({ kind: "selection", requestId: 1, selection: { text: "quote", truncated: false, elementPath: "h2", lines: { start: 2, end: 3 }, rect: { x: 0, y: 0, width: 10, height: 10 } } }));
    expect((await answered)?.text).toBe("quote");
    expect(await bridge.requestSelection(5)).toBeNull();
  });

  test("restoreScroll sends a clamped command; dispose detaches and settles pending requests", async () => {
    const { target, iframe, sent, listeners } = harness();
    const bridge = connectFrameBridge(iframe, {}, { window: target });
    bridge.restoreScroll(-20);
    bridge.restoreScroll(310.6);
    bridge.setPicker(true);
    bridge.setPicker(false);
    expect(sent.map(entry => entry.command)).toEqual([
      { kind: "restore-scroll", y: 0 }, { kind: "restore-scroll", y: 311 },
      { kind: "picker", on: true }, { kind: "picker", on: false },
    ]);
    const pending = bridge.requestSelection(60_000);
    bridge.dispose();
    expect(await pending).toBeNull();
    expect(listeners.size).toBe(0);
  });
});
