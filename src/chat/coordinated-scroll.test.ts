import { afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { TimelineAnchorController } from "./anchor";
import { CoordinatedScrollOwner, coordinatedScrollOwner } from "./coordinated-scroll";
import { consumeForZoom } from "../zoom/gestures";

const disposals: Array<() => void> = [];
afterEach(() => { for (const dispose of disposals.splice(0).reverse()) dispose(); });

function fixture(followMotion?: () => "smooth" | "instant", endThreshold?: number, positions = true) {
  const { document, window } = parseHTML("<html><body><div></div></body></html>");
  const element = document.querySelector("div")! as unknown as HTMLElement;
  const frames = new Map<number, FrameRequestCallback>();
  let sequence = 0;
  let top = 300;
  let extent = 600;
  let viewport = 300;
  let itemTop = 0;
  let active = true;
  const writes: number[] = [];
  Object.defineProperties(element, {
    scrollTop: { get: () => top, set: value => { top = Math.max(0, Math.min(value, extent - viewport)); writes.push(top); } },
    scrollHeight: { get: () => extent }, clientHeight: { get: () => viewport },
  });
  const anchor = new TimelineAnchorController(endThreshold);
  const options = {
    followMotion,
    anchor, position: positions ? anchor : undefined, active: () => active,
    measure: (includeItems: boolean, _preserveAnchor?: boolean) => ({ scrollTop: top, scrollHeight: extent, clientHeight: viewport,
      items: includeItems ? [{ id: "line", top: itemTop - top, bottom: itemTop - top + 1000 }] : [] }),
    requestFrame: (callback: FrameRequestCallback) => { frames.set(++sequence, callback); return sequence; },
    cancelFrame: (id: number) => { frames.delete(id); },
  };
  const owner = new CoordinatedScrollOwner(element, options);
  disposals.push(() => owner.dispose());
  return { element, owner, anchor, frames, writes, options, document,
    grow: (height: number) => { extent = height; top = Math.min(top, extent - viewport); },
    resize: (height: number) => { viewport = height; },
    move: (value: number) => { top = value; },
    shift: (value: number) => { itemTop = value; },
    hide: () => { active = false; },
    show: () => { active = true; },
    event: (name: string, fields = {}) => { element.dispatchEvent(Object.assign(new window.Event(name, { bubbles: true }), fields) as unknown as Event); },
    eventAt: (target: { dispatchEvent(event: Event): boolean }, name: string, fields = {}) => {
      target.dispatchEvent(Object.assign(new window.Event(name, { bubbles: true }), fields) as unknown as Event);
    },
    flush: (timestamp?: number) => { const pending = [...frames.values()]; frames.clear(); for (const callback of pending) callback(timestamp ?? sequence); },
  };
}

function stubRect(element: object, rect: () => { top: number; bottom: number }): void {
  Object.defineProperty(element, "getBoundingClientRect", { configurable: true, value: rect });
}

function toggleFixture() {
  const f = fixture();
  f.grow(900); f.move(100); f.owner.pause();
  const measure = f.options.measure;
  let controlTop = 340;
  f.options.measure = (includeItems, preserveAnchor) => {
    const geometry = measure(includeItems, preserveAnchor);
    if (includeItems) geometry.items.push({ id: "control", top: controlTop - geometry.scrollTop, bottom: controlTop + 30 - geometry.scrollTop });
    return geometry;
  };
  return { ...f, growAboveControl: () => { controlTop += 90; }, controlOffset: () => controlTop - f.element.scrollTop };
}

/** The band the platform leaves above the software keyboard. While a request
 *  is answered the scroller keeps its full height and the keyboard covers its
 *  lower part, so this is the only thing that says where the reader can see. */
function withVisibleBand(band: { height: number; offsetTop: number; width?: number; scale?: number }, run: () => void, layout: { innerWidth?: number; innerHeight?: number } = {}): void {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, writable: true, value: { visualViewport: band, ...layout } });
  try { run(); } finally {
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window");
  }
}

/** The scroller's computed padding, which LinkeDOM does not compute.
 * `reads` counts the style reads. */
function withBottomPadding(padding: number, run: (reads: { count: number }) => void): void {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "getComputedStyle");
  const reads = { count: 0 };
  Object.defineProperty(globalThis, "getComputedStyle", { configurable: true, writable: true, value: () => {
    reads.count++;
    return { paddingBottom: `${padding}px` };
  } });
  try { run(reads); } finally {
    if (previous) Object.defineProperty(globalThis, "getComputedStyle", previous);
    else Reflect.deleteProperty(globalThis, "getComputedStyle");
  }
}

describe("coordinated scrolling", () => {
  test("a clamp left by a layout change goes on following, and the reader's own scroll still pauses", () => {
    const f = fixture();
    f.grow(900); f.owner.request(); f.flush(1);
    expect(f.element.scrollTop).toBe(600);
    // The surface passed through a taller scrollport and back within one task.
    f.owner.layoutChanged();
    f.move(587); f.event("scroll");
    expect(f.anchor.isPinned()).toBe(true);
    f.flush(2); f.flush(3);
    expect(f.element.scrollTop).toBe(600);
    // The change is over: the next movement up is the reader's.
    f.move(560); f.event("scroll");
    expect(f.anchor.isPinned()).toBe(false);
  });

  test("an upward way longer than the window beside the scrollport is the reader's, also during a layout change", () => {
    const f = fixture();
    Object.defineProperty(f.document, "defaultView", { configurable: true, value: { innerHeight: 500 } });
    f.grow(2000); f.owner.request(); f.flush(1);
    f.owner.layoutChanged();
    f.move(1400); f.event("scroll");
    expect(f.anchor.isPinned()).toBe(false);
  });

  test("a reveal of a focused transcript control during a layout change is not a clamp", () => {
    const f = fixture();
    f.grow(900); f.owner.request(); f.flush(1);
    f.owner.layoutChanged();
    const control = f.document.createElement("button");
    f.element.append(control as unknown as Node);
    Object.defineProperty(f.document, "activeElement", { configurable: true, value: control });
    f.move(300); f.event("scroll");
    expect(f.anchor.isPinned()).toBe(false);
  });

  test("upward input during a layout change is the reader's", () => {
    const f = fixture();
    f.grow(900); f.owner.request(); f.flush(1);
    f.owner.layoutChanged();
    f.event("wheel", { deltaY: -40 });
    f.move(560); f.event("scroll");
    expect(f.anchor.isPinned()).toBe(false);
  });

  for (const saved of [{ kind: "following" as const }, { kind: "anchor" as const, anchor: { itemId: "line", offset: -100 } }]) {
    test(`the outgoing end's clamp during a layout change does not replace a staged ${saved.kind} position`, () => {
      const f = fixture();
      Object.defineProperty(f.document, "defaultView", { configurable: true, value: { innerHeight: 500 } });
      f.grow(900); f.owner.request(); f.flush(1);
      f.owner.restorePosition(saved);
      f.owner.layoutChanged();
      f.move(580); f.event("scroll");
      expect(f.owner.capturePosition()).toEqual(saved);
      // Further from the end than the scrollport can have grown: the reader's.
      f.move(390); f.event("scroll");
      expect(f.owner.capturePosition()).toEqual({ kind: "paused", top: 390 });
    });
  }

  test("a reader's input during staging still wins over a layout change", () => {
    const f = fixture();
    f.grow(900); f.owner.request(); f.flush(1);
    f.owner.restorePosition({ kind: "anchor", anchor: { itemId: "line", offset: -100 } });
    f.owner.layoutChanged();
    f.event("wheel", { deltaY: -20 }); f.move(580); f.event("scroll");
    expect(f.owner.capturePosition()).toEqual({ kind: "paused", top: 580 });
  });

  test("pending position capture survives empty layout, cancellation and hide until an actual render", () => {
    const f = fixture();
    const saved = { kind: "anchor" as const, anchor: { itemId: "line", offset: -100 } };
    f.owner.restorePosition(saved);
    f.owner.beforeMutation();
    f.owner.request(); f.flush(0);
    expect(f.owner.capturePosition()).toEqual(saved);
    expect(f.writes).toEqual([]);
    f.owner.cancel(); f.hide(); f.owner.flush(20, { rendered: true });
    expect(f.owner.capturePosition()).toEqual(saved);
    f.show(); f.shift(50);
    f.owner.flush(40, { rendered: true });
    expect(f.element.scrollTop).toBe(150);
    expect(f.anchor.isPinned()).toBe(false);
    expect(f.writes).toEqual([150]);
  });

  test("layout, clamps and correction echoes cannot supersede pending intent but a real pause can", () => {
    const f = fixture();
    f.owner.request(); f.flush(0);
    f.move(200); f.anchor.pause(f.options.measure(true));
    f.shift(20); f.owner.request(); f.flush(20);
    f.event("scroll");
    const saved = { kind: "anchor" as const, anchor: { itemId: "line", offset: -120 } };
    f.owner.restorePosition(saved);
    f.event("scroll");
    expect(f.owner.capturePosition()).toEqual(saved);
    f.grow(450); f.event("scroll"); f.flush(40);
    expect(f.owner.capturePosition()).toEqual(saved);
    f.event("wheel", { deltaY: -1 });
    expect(f.owner.capturePosition()).toEqual({ kind: "paused", top: 150 });
    f.owner.request(); f.flush(60);
    expect(f.owner.capturePosition()).toEqual({ kind: "paused", top: 150 });
    f.hide(); f.move(100); f.event("wheel", { deltaY: -1 });
    expect(f.owner.capturePosition()).toEqual({ kind: "paused", top: 150 });
    f.show(); f.owner.flush(80, { rendered: true });
    expect(f.element.scrollTop).toBe(150);
    expect(f.anchor.isPinned()).toBe(false);
  });

  test("native, key and touch reader pauses supersede restoration without capturing outgoing rows", () => {
    for (const input of ["native", "key", "touch"] as const) {
      const f = fixture();
      f.owner.restorePosition({ kind: "anchor", anchor: { itemId: "incoming", offset: -20 } });
      if (input === "native") { f.move(250); f.event("scroll"); }
      else if (input === "key") f.event("keydown", { key: "ArrowUp" });
      else {
        f.event("touchstart", { touches: [{ clientY: 100 }] });
        f.event("touchmove", { touches: [{ clientY: 110 }] });
      }
      const top = input === "native" ? 250 : 300;
      expect(f.owner.capturePosition()).toEqual({ kind: "paused", top });
      f.event("scroll");
      expect(f.owner.capturePosition()).toEqual({ kind: "paused", top });
      f.owner.flush(20, { rendered: true });
      f.grow(900); f.owner.request(true); f.flush(40);
      expect(f.element.scrollTop).toBe(top);
      expect(f.anchor.isPinned()).toBe(false);
    }
  });

  test("a short clamp of the outgoing bottom does not supersede pending saved restoration", () => withBottomPadding(16, () => {
    const f = fixture();
    f.grow(1300); f.owner.request(); f.flush(0);
    expect(f.element.scrollTop).toBe(1000);
    const saved = { kind: "anchor" as const, anchor: { itemId: "line", offset: -100 } };
    f.owner.restorePosition(saved);
    // Before the incoming transcript renders, WebKit clamps the outgoing
    // bottom 1000 to 984 and restores the extent, with no reader input.
    f.move(984); f.event("scroll");
    expect(f.owner.capturePosition()).toEqual(saved);
    f.flush(16);
    f.shift(50); f.owner.flush(32, { rendered: true });
    expect({ top: f.element.scrollTop, following: f.anchor.isPinned() }).toEqual({ top: 150, following: false });
  }));
  test("a reader's input during staging still wins where the short clamp would land", () => withBottomPadding(16, () => {
    const f = fixture();
    f.grow(1300); f.owner.request(); f.flush(0);
    f.owner.restorePosition({ kind: "anchor", anchor: { itemId: "line", offset: -100 } });
    f.event("wheel", { deltaY: -1 }); f.move(984); f.event("scroll");
    expect(f.owner.capturePosition()).toEqual({ kind: "paused", top: 984 });
  }));

  test("Latest and native downward arrival supersede pending saved restoration", () => {
    for (const input of ["latest", "native"] as const) {
      const f = fixture(() => "smooth");
      f.move(200);
      f.owner.restorePosition({ kind: "anchor", anchor: { itemId: "incoming", offset: -20 } });
      f.event("wheel", { deltaY: -1 });
      if (input === "latest") f.owner.latest();
      else { f.move(199); f.event("scroll"); f.move(252); f.event("scroll"); }
      expect(f.owner.capturePosition()).toEqual({ kind: "following" });
      f.owner.flush(20, { rendered: true });
      f.grow(900); f.owner.request(true);
      for (let timestamp = 40; timestamp <= 400; timestamp += 20) f.flush(timestamp);
      expect(f.element.scrollTop).toBe(600);
      expect(f.anchor.isPinned()).toBe(true);
    }
  });

  test("a pending pause captures native progress even when the empty outgoing extent masks movement", () => {
    const f = fixture();
    f.grow(300); f.move(700);
    f.owner.restorePosition({ kind: "anchor", anchor: { itemId: "incoming", offset: -20 } });
    f.event("wheel", { deltaY: -1 });
    f.move(650); f.event("scroll");
    expect(f.owner.capturePosition()).toEqual({ kind: "paused", top: 650 });
    f.grow(2000); f.owner.flush(20, { rendered: true });
    expect(f.element.scrollTop).toBe(650);
    expect(f.anchor.isPinned()).toBe(false);
  });

  test("an actual-render handshake survives an earlier same-frame write and retires queued placement", () => {
    for (const kind of ["following", "anchor"] as const) {
      const f = fixture(() => "smooth");
      f.grow(1000); f.owner.request(); f.flush(20);
      expect(f.writes).toEqual([700]);
      f.owner.restorePosition(kind === "following" ? { kind } : { kind, anchor: { itemId: "line", offset: -100 } });
      f.grow(1200); f.owner.request(); f.flush(20);
      f.owner.flush(20, { rendered: true });
      expect(f.writes).toEqual([700]);
      f.flush(40);
      expect(f.writes).toEqual([700, kind === "following" ? 900 : 100]);
      expect(f.frames.size).toBe(0);
    }
  });

  test("extent-driven downward placement does not impersonate Latest before initial rendering", () => {
    const f = fixture();
    f.owner.restorePosition({ kind: "following" });
    f.grow(900); f.move(600); f.event("scroll");
    // The incoming render starts at its own origin, not the loading layout's end.
    f.move(0);
    f.owner.flush(20, { rendered: true });
    expect(f.writes).toEqual([]);
    f.flush(40);
    expect(f.writes).toEqual([600]);
  });

  test("durable capture excludes an answer hold while a later real pause replaces it", () => {
    const f = fixture();
    stubRect(f.element, () => ({ top: 0, bottom: 300 }));
    const field = f.document.createElement("input");
    f.element.append(field);
    stubRect(field, () => ({ top: 400 - f.element.scrollTop, bottom: 440 - f.element.scrollTop }));
    f.owner.request(); f.flush(0);
    f.owner.hold(field as unknown as HTMLElement); f.flush(20);
    expect(f.element.scrollTop).toBe(140);
    expect(f.anchor.isPinned()).toBe(false);
    expect(f.owner.capturePosition()).toEqual({ kind: "following" });
    f.owner.cancel();
    expect(f.owner.capturePosition()).toEqual({ kind: "following" });
    f.owner.hold(field as unknown as HTMLElement); f.flush(40);
    f.event("wheel", { deltaY: -1 });
    expect(f.owner.capturePosition()).toEqual({ kind: "anchor", anchor: { itemId: "line", offset: -140 } });
    expect(f.owner.isHolding(field as unknown as HTMLElement)).toBe(false);
  });

  test("adapters without timeline positions retain their original hold release and cancellation behavior", () => {
    for (const following of [false, true]) for (const ending of ["release", "cancel"] as const) {
      const f = fixture(undefined, undefined, false);
      stubRect(f.element, () => ({ top: 0, bottom: 300 }));
      const field = f.document.createElement("input");
      f.element.append(field);
      stubRect(field, () => ({ top: 400 - f.element.scrollTop, bottom: 440 - f.element.scrollTop }));
      f.owner.request(); f.flush(0);
      if (!following) { f.move(200); f.owner.pause(); }
      f.owner.hold(field as unknown as HTMLElement); f.flush(20);
      expect(f.element.scrollTop).toBe(140);
      const writes = [...f.writes];
      f.owner[ending]();
      expect(f.writes).toEqual(writes);
      expect(f.anchor.isPinned()).toBe(following);
      f.owner.request(); f.flush(40);
      expect(f.element.scrollTop).toBe(following ? 300 : 140);
    }
  });

  test("cancelling a paused answer hold retains its original semantic position without writing", () => {
    const f = fixture();
    stubRect(f.element, () => ({ top: 0, bottom: 300 }));
    const field = f.document.createElement("input");
    f.element.append(field);
    stubRect(field, () => ({ top: 400 - f.element.scrollTop, bottom: 440 - f.element.scrollTop }));
    f.move(200); f.owner.pause();
    const saved = { kind: "anchor" as const, anchor: { itemId: "line", offset: -200 } };
    f.owner.hold(field as unknown as HTMLElement); f.flush(20);
    expect(f.element.scrollTop).toBe(140);
    expect(f.owner.capturePosition()).toEqual(saved);
    const writes = [...f.writes];
    f.owner.cancel();
    expect(f.writes).toEqual(writes);
    expect(f.owner.capturePosition()).toEqual(saved);
    f.owner.request(); f.flush(40);
    expect(f.element.scrollTop).toBe(200);
    expect(f.anchor.isPinned()).toBe(false);
  });

  test("releasing a paused answer hold retains durable reading without undoing live focus placement", () => {
    const f = fixture();
    stubRect(f.element, () => ({ top: 0, bottom: 300 }));
    const field = f.document.createElement("input");
    f.element.append(field);
    stubRect(field, () => ({ top: 400 - f.element.scrollTop, bottom: 440 - f.element.scrollTop }));
    f.move(200); f.event("wheel", { deltaY: -1 }); f.event("scroll");
    const saved = { kind: "anchor" as const, anchor: { itemId: "line", offset: -200 } };
    f.owner.hold(field as unknown as HTMLElement); f.flush(20);
    expect(f.element.scrollTop).toBe(140);
    const writes = [...f.writes];
    f.owner.release();
    f.owner.release(); // Repeated focus synchronization does not discard it.
    expect(f.writes).toEqual(writes);
    expect(f.owner.capturePosition()).toEqual(saved);
    f.event("scroll"); // A late echo of the temporary placement is not input.
    f.shift(50); f.grow(900); f.owner.request(true); f.flush(40);
    expect(f.element.scrollTop).toBe(190);
    expect(f.owner.capturePosition()).toEqual(saved);
    f.owner.cancel(); // Departure restores the durable, not temporary, anchor.
    f.owner.request(); f.flush(60);
    expect(f.element.scrollTop).toBe(250);
    expect(f.anchor.isPinned()).toBe(false);
  });

  for (const positions of [false, true]) for (const following of [false, true]) test(`passive snapshot after answer release preserves live and durable reading with positions=${positions}, following=${following}`, () => {
    const f = fixture(undefined, undefined, positions);
    stubRect(f.element, () => ({ top: 0, bottom: 300 }));
    const field = f.document.createElement("input");
    f.element.append(field);
    stubRect(field, () => ({ top: 400 - f.element.scrollTop, bottom: 440 - f.element.scrollTop }));
    f.owner.request(); f.flush(0);
    if (!following) { f.move(200); f.event("wheel", { deltaY: -1 }); f.event("scroll"); }
    const saved = positions ? f.owner.capturePosition() : undefined;
    f.owner.hold(field as unknown as HTMLElement); f.flush(20);
    expect(f.element.scrollTop).toBe(140);
    f.owner.release(); f.flush(40);
    const writes = [...f.writes];
    f.owner.cancel("snapshot");
    f.owner.cancel("snapshot");
    expect(f.writes).toEqual(writes);
    if (saved) expect(f.owner.capturePosition()).toEqual(saved);
    f.shift(50); f.grow(900); f.owner.request(true); f.flush(60);
    expect(f.element.scrollTop).toBe(following ? 600 : 190);
    if (saved) {
      expect(f.owner.capturePosition()).toEqual(saved);
      f.owner.cancel();
      f.owner.restorePosition(saved);
      f.shift(100);
      f.owner.flush(80, { rendered: true }); f.flush(100);
      expect(f.element.scrollTop).toBe(following ? 600 : 300);
    }
  });

  for (const snapshot of [false, true]) for (const choice of ["native focus scroll", "reveal", "activity selection", "pause", "Latest"] as const) test(`${choice} supersedes durable reading after answer release${snapshot ? " and passive snapshot" : ""}`, () => {
    const f = fixture();
    stubRect(f.element, () => ({ top: 0, bottom: 300 }));
    const field = f.document.createElement("input");
    const button = f.document.createElement("button");
    f.element.append(field, button);
    stubRect(field, () => ({ top: 400 - f.element.scrollTop, bottom: 440 - f.element.scrollTop }));
    stubRect(button, () => ({ top: 350 - f.element.scrollTop, bottom: 370 - f.element.scrollTop }));
    f.move(200); f.event("wheel", { deltaY: -1 }); f.event("scroll");
    f.owner.hold(field as unknown as HTMLElement); f.flush(20);
    f.owner.release();
    if (snapshot) f.owner.cancel("snapshot");
    if (choice === "native focus scroll") { f.move(100); f.event("scroll"); }
    else if (choice === "reveal") { f.owner.reveal(button as unknown as HTMLElement, { align: "end" }); f.flush(40); }
    else if (choice === "activity selection") f.owner.beforeMutation("line");
    else if (choice === "pause") f.event("wheel", { deltaY: -1 });
    else f.owner.latest();
    const expected = choice === "Latest" ? { kind: "following" as const } : {
      kind: "anchor" as const, anchor: { itemId: "line", offset: choice === "native focus scroll" ? -100 : choice === "reveal" ? -70 : -140 },
    };
    expect(f.owner.capturePosition()).toEqual(expected);
    f.owner.cancel();
    expect(f.owner.capturePosition()).toEqual(expected);
  });

  // A gesture the browser could not scroll natively (a touch pan a zoomed
  // visual hands on at its edge) is still the reader's own movement.
  test("a reader scroll upward pauses following at once, and the owner does not write over it", () => {
    const f = fixture(() => "smooth");
    expect(f.anchor.isPinned()).toBe(true);
    f.owner.readerScrollBy(-40);
    expect(f.anchor.isPinned()).toBe(false);
    expect(f.element.scrollTop).toBe(260);
    f.event("scroll");
    const before = f.writes.length;
    f.grow(900); f.owner.request(true); f.flush(16); f.flush(320);
    expect(f.writes.slice(before)).toEqual([]);
    expect(f.element.scrollTop).toBe(260);
    expect(f.anchor.isPinned()).toBe(false);
  });
  test("a reader scroll downward to within 48px of the bottom resumes following, unlike a navigation reveal", () => {
    for (const scroll of ["reader", "reveal"] as const) {
      const f = fixture(() => "smooth");
      f.move(200); f.owner.pause();
      f.move(199); f.event("scroll");
      if (scroll === "reader") f.owner.readerScrollBy(70);
      else expect(f.owner.revealBy(70)).toBe(true);
      f.event("scroll");
      expect(f.element.scrollTop).toBe(269);
      expect(f.anchor.isPinned()).toBe(scroll === "reader");
    }
  });
  test("an inactive owner still scrolls for the reader, with no following to pause", () => {
    const f = fixture();
    f.hide();
    f.owner.readerScrollBy(-40);
    expect(f.element.scrollTop).toBe(260);
    f.show();
    expect(f.anchor.isPinned()).toBe(true);
  });
  test("native downward timeline arrival respects the 48px boundary", () => {
    for (const gap of [49, 48, 47.9, 20, 0.4, 0]) {
      const f = fixture(() => "smooth");
      f.move(200); f.owner.pause();
      f.move(199); f.event("scroll");
      f.move(300 - gap); f.event("scroll");
      expect(f.anchor.isPinned()).toBe(gap <= 48);
    }
  });
  for (const shrink of [0, 18]) test(`loaded paused downward arrival resumes with ${shrink}px simultaneous viewport shrink`, () => {
    const f = fixture();
    f.resize(606); f.grow(1608); f.move(378); f.owner.pause();
    f.move(377); f.event("scroll"); // Consume the earlier upward intent.
    f.resize(606 - shrink); f.move(1001); f.event("scroll");
    expect(f.anchor.isPinned()).toBe(true);
    f.owner.request(); f.flush(20);
    expect(f.element.scrollTop).toBe(1002 + shrink);
    f.resize(568); f.owner.request(true); f.flush(40);
    expect(f.element.scrollTop).toBe(1040);
  });

  test("layout-only range growth cannot resume a loaded paused reader", () => {
    const f = fixture();
    f.move(281); f.owner.pause(); f.move(280); f.event("scroll");
    f.resize(282); f.event("scroll");
    expect(f.anchor.isPinned()).toBe(false);
    f.owner.request(); f.flush(20);
    expect(f.element.scrollTop).toBe(280);
  });
  test("resize clamping a paused reader into the arrival band does not resume", () => {
    const f = fixture();
    f.move(281); f.owner.pause(); f.move(280); f.event("scroll");
    f.resize(340); f.move(260); f.event("scroll");
    expect(f.anchor.isPinned()).toBe(false);
    f.owner.request(); f.flush(20);
    expect(f.element.scrollTop).toBe(260);
  });
  test("range growth cannot turn an unchanged raw elastic position into downward reader arrival", () => {
    const f = fixture();
    f.move(330); f.owner.pause(); f.move(329); f.event("scroll");
    f.resize(260); f.event("scroll"); // Normalized top rises 300→329; raw top does not.
    expect(f.anchor.isPinned()).toBe(false);
    f.owner.request(); f.flush(20);
    expect(f.element.scrollTop).toBe(329);
  });
  test("a paused correction echo during range growth cannot resume following", () => {
    const f = fixture();
    f.move(281); f.owner.pause(); f.move(280); f.event("scroll");
    f.shift(1); f.owner.request(); f.flush(20);
    expect(f.element.scrollTop).toBe(281);
    f.resize(282); f.event("scroll");
    expect(f.anchor.isPinned()).toBe(false);
  });
  for (const position of [{ kind: "following" as const }, { kind: "anchor" as const, anchor: { itemId: "line", offset: -100 } }]) {
    test(`layout-driven downward movement preserves pending ${position.kind} placement`, () => {
      const f = fixture();
      f.owner.restorePosition(position);
      f.resize(282); f.move(300); f.event("scroll");
      expect(f.owner.capturePosition()).toEqual(position);
      f.move(0); f.owner.flush(20, { rendered: true }); f.flush(40);
      expect(f.element.scrollTop).toBe(position.kind === "following" ? 318 : 100);
    });
  }
  for (const consumed of [false, true]) test(`${consumed ? "consumed" : "unconsumed"} upward intent does not resume inside the arrival band on resize`, () => {
    const f = fixture();
    f.move(281); f.owner.pause();
    if (consumed) { f.move(280); f.event("scroll"); }
    f.resize(282); f.move(consumed ? 279 : 300); f.event("scroll");
    expect(f.anchor.isPinned()).toBe(false);
  });

  test("tiny native downward steps resume at fractional bottom without rounding", () => {
    // Also exercise the old arrival policy so restoring 48px cannot hide a
    // native-movement classification regression.
    for (const threshold of [undefined, 0.5]) {
      const f = fixture(() => "smooth", threshold);
      f.owner.request(); f.flush(0);
      f.move(299.4); f.anchor.pause(f.options.measure(true));
      f.event("scroll");
      expect(f.anchor.isPinned()).toBe(false);
      f.move(299.6); f.event("scroll");
      expect(f.anchor.isPinned()).toBe(true);
      f.flush(16); f.flush(32);
      expect(f.writes).toEqual([]);
      expect(f.element.scrollTop).toBe(299.6);
      f.move(300); f.event("scroll"); f.flush(48);
      expect(f.writes).toEqual([]);
      expect(f.element.scrollTop).toBe(300);
    }
  });
  test("tiny native downward steps cross the inclusive timeline arrival band", () => {
    const f = fixture(() => "smooth");
    f.move(251.8); f.anchor.pause(f.options.measure(true)); f.event("scroll");
    expect(f.anchor.isPinned()).toBe(false);
    f.move(252.1); f.event("scroll");
    expect(f.anchor.isPinned()).toBe(true);
  });
  test("restored fractional position and correction echoes wait for a real downward arrival", () => {
    const f = fixture(() => "smooth");
    f.move(251.8);
    f.anchor.restore({ itemId: "line", offset: -251.8 });
    f.owner.request(); f.flush(0);
    f.event("scroll"); f.event("scroll");
    expect(f.anchor.isPinned()).toBe(false);
    expect(f.writes).toEqual([]);
    f.move(252.1); f.event("scroll");
    expect(f.anchor.isPinned()).toBe(true);
    f.event("wheel", { deltaY: -0.1 });
    expect(f.anchor.isPinned()).toBe(false);
    f.move(252); f.event("scroll");
    f.owner.request(true); f.flush(16); f.event("scroll");
    expect(f.anchor.isPinned()).toBe(false);
    expect(f.element.scrollTop).toBe(252);
  });
  test("native elastic scrolling beyond latest is not snapped back by follow frames", () => {
    const f = fixture(() => "smooth");
    f.owner.request(); f.flush(0);
    const before = f.writes.length;
    // Safari exposes the compositor's elastic excursion through scrollTop.
    // Native movement can exceed the range; a script assignment clamps it.
    f.move(330); f.event("scroll");
    f.flush(16); f.flush(32);
    expect(f.writes.slice(before)).toEqual([]);
    expect(f.element.scrollTop).toBe(330);
  });
  test("shrinking layout during bottom rebound preserves follow intent and explicit upward pauses", () => {
    for (const paused of [false, true]) {
      const f = fixture(() => "smooth");
      f.owner.request(); f.flush(0);
      f.move(330); f.event("scroll"); f.flush(16);
      if (paused) f.event("wheel", { deltaY: -1 });
      // The native excursion can outlive the extent that started it.
      f.grow(550); f.move(265); f.event("scroll"); f.flush(32);
      expect(f.anchor.isPinned()).toBe(!paused);
      expect(f.element.scrollTop).toBe(265);
      expect(f.writes).toEqual([]);
      f.move(250); f.event("scroll"); f.flush(48);
      expect(f.anchor.isPinned()).toBe(!paused);
      f.grow(650); f.owner.request(true); f.flush(64); f.flush(304);
      expect(f.element.scrollTop).toBe(paused ? 250 : 350);
    }
  });
  test("native bottom rebound keeps following until real upward input takes over", () => {
    const f = fixture(() => "smooth");
    f.owner.request(); f.flush(0);
    f.move(100); f.owner.pause();
    f.move(90); f.event("scroll");
    f.move(330); f.event("scroll"); f.flush(16);
    for (const top of [320, 305, 300]) {
      f.move(top); f.event("scroll"); f.flush(32 + top);
      expect(f.anchor.isPinned()).toBe(true);
      expect(f.element.scrollTop).toBe(top);
    }
    expect(f.writes).toEqual([]);
    f.grow(700); f.owner.request(true); f.flush(400); f.flush(640);
    expect(f.element.scrollTop).toBe(400);
    f.move(430); f.event("scroll"); f.flush(660);
    f.event("wheel", { deltaY: -1 });
    f.move(390); f.event("scroll");
    expect(f.anchor.isPinned()).toBe(false);
    f.grow(800); f.owner.request(true); f.flush(700);
    expect(f.element.scrollTop).toBe(390);
  });
  test("native fractional bottom arrival is not rounded by an automatic follow write", () => {
    const f = fixture(() => "smooth");
    f.owner.request(); f.flush(0);
    f.move(100); f.owner.pause(); f.move(90); f.event("scroll");
    f.move(299.75); f.event("scroll");
    expect(f.anchor.isPinned()).toBe(true);
    f.flush(16); f.flush(32);
    expect(f.writes).toEqual([]);
    expect(f.element.scrollTop).toBe(299.75);
    f.grow(700); f.owner.request(true); f.flush(48); f.flush(288);
    expect(f.element.scrollTop).toBe(400);
  });
  test("native fractional arrival also retires an in-flight catch-up without a final write", () => {
    const f = fixture(() => "smooth");
    f.owner.request(); f.flush(0);
    f.grow(900); f.owner.request(true); f.flush(16); f.flush(48);
    expect(f.element.scrollTop).toBeGreaterThan(300);
    const before = f.writes.length;
    f.move(599.75); f.event("scroll"); f.flush(64); f.flush(304);
    expect(f.writes.slice(before)).toEqual([]);
    expect(f.element.scrollTop).toBe(599.75);
    expect(f.anchor.isPinned()).toBe(true);
  });
  test("paused elastic excursions are not clamped by unchanged layout work", () => {
    for (const [excursion, rowOffset] of [[-30, 0], [330, 0], [-30.1, 200.3], [330.1, 200.3]] as const) {
      const f = fixture(() => "smooth");
      f.owner.request(); f.flush(0);
      f.shift(rowOffset);
      f.move(excursion); f.event("scroll");
      f.event("wheel", { deltaY: -1 });
      expect(f.anchor.isPinned()).toBe(false);
      const before = f.writes.length;
      f.owner.request(); f.flush(16);
      expect(f.writes.slice(before)).toEqual([]);
      expect(f.element.scrollTop).toBe(excursion);
      f.move(excursion < 0 ? 0 : 300); f.event("scroll");
      f.owner.request(); f.flush(32);
      expect(f.anchor.isPinned()).toBe(false);
      expect(f.writes.slice(before)).toEqual([]);
    }
  });
  test("a targeted geometry adapter keeps the explicitly activated row anchored", () => {
    const f = fixture();
    f.move(100); f.owner.pause();
    const measure = f.options.measure;
    f.options.measure = (includeItems, preserveAnchor, preferredItemId?: string) => {
      const geometry = measure(includeItems, preserveAnchor);
      if (includeItems && preferredItemId === "control") {
        geometry.items.push({ id: "control", top: 120, bottom: 150 });
      }
      return geometry;
    };
    f.owner.beforeMutation("control");
    expect(f.anchor.currentAnchor()).toEqual({ itemId: "control", offset: 120 });
  });
  test("an activated row takes priority over a queued passive correction", () => {
    const f = toggleFixture();
    f.owner.beforeMutation(); f.owner.request();
    f.owner.beforeMutation("control");
    f.growAboveControl();
    f.event("scroll"); // An earlier correction's delayed echo has no new reader movement.
    f.owner.beforeMutation(); f.owner.request();
    f.flush();
    expect(f.element.scrollTop).toBe(190);
    expect(f.controlOffset()).toBe(240);
    expect(f.writes).toEqual([190]);
  });
  test("an activated row survives a no-write frame before a passive render", () => {
    const f = toggleFixture();
    f.owner.beforeMutation("control"); f.owner.request(); f.flush(16);
    expect(f.writes).toEqual([]);
    f.owner.beforeMutation();
    f.growAboveControl();
    f.owner.request(true); f.flush(32);
    expect(f.writes).toEqual([190]);
    expect(f.controlOffset()).toBe(240);
  });
  test("a correction echo cannot discard the activated row before a deferred render correction", () => {
    const f = toggleFixture();
    f.owner.beforeMutation("control"); f.owner.request();
    f.growAboveControl(); f.flush(16);
    expect(f.writes).toEqual([190]);
    f.owner.beforeMutation();
    f.growAboveControl();
    f.owner.flush(16, { rendered: true });
    f.event("scroll");
    f.flush(32);
    expect(f.writes).toEqual([190, 280]);
    expect(f.controlOffset()).toBe(240);
  });
  test("a later correction write renews protection against its scroll echo", () => {
    const f = toggleFixture();
    f.owner.beforeMutation("control"); f.owner.request(); f.flush(16);
    expect(f.writes).toEqual([]);
    f.growAboveControl(); f.flush(32);
    expect(f.writes).toEqual([190]);
    f.owner.beforeMutation();
    f.growAboveControl();
    f.owner.flush(32, { rendered: true });
    f.event("scroll");
    f.flush(48);
    expect(f.writes).toEqual([190, 280]);
    expect(f.controlOffset()).toBe(240);
  });
  test("a queued transcript frame owns the activated row's first-paint correction", () => {
    const f = toggleFixture();
    let pending: "frame" | undefined = "frame";
    Object.assign(f.options, { pendingRender: () => pending });
    f.owner.beforeMutation("control"); f.owner.request();
    f.growAboveControl(); f.flush(16);
    expect(f.writes).toEqual([]);
    pending = undefined;
    f.owner.beforeMutation();
    f.growAboveControl();
    f.owner.flush(16, { rendered: true });
    expect(f.writes).toEqual([280]);
    expect(f.controlOffset()).toBe(240);
  });
  test("an activation supersedes an older incomplete native focus observation", () => {
    const f = toggleFixture();
    stubRect(f.element, () => ({ top: 0, bottom: 300 }));
    const button = f.document.createElement("button"); f.element.append(button);
    Object.defineProperty(f.document, "activeElement", { configurable: true, get: () => button });
    stubRect(button, () => ({ top: 320 - f.element.scrollTop, bottom: 350 - f.element.scrollTop }));
    f.move(0); f.event("scroll");
    f.eventAt(button, "focusin"); f.move(100);
    f.owner.beforeMutation("control"); f.owner.request();
    f.growAboveControl();
    f.flush(16);
    expect(f.writes).toEqual([190]);
    expect(f.controlOffset()).toBe(240);
  });
  test("a settled activation no longer takes priority over later reading growth", () => {
    const f = toggleFixture();
    f.owner.beforeMutation("control"); f.owner.request();
    f.flush(16); f.flush(32);
    expect(f.frames.size).toBe(0);
    f.growAboveControl();
    f.owner.request(true); f.flush(48);
    expect(f.element.scrollTop).toBe(100);
    expect(f.writes).toEqual([]);
  });
  test("a quiet frame cannot expire the chosen row ahead of already queued transcript work", () => {
    const f = toggleFixture();
    let pending: "timer" | undefined = "timer";
    Object.assign(f.options, { pendingRender: () => pending });
    f.owner.beforeMutation("control"); f.owner.request();
    f.flush(16); f.flush(32);
    expect(f.writes).toEqual([]);
    pending = undefined;
    f.owner.beforeMutation();
    f.growAboveControl(); f.owner.request(true); f.flush(48);
    expect(f.writes).toEqual([190]);
    expect(f.controlOffset()).toBe(240);
  });
  test("a passive snapshot replacement preserves the explicitly selected row until it paints", () => {
    const f = toggleFixture();
    f.owner.beforeMutation("control"); f.owner.request();
    f.owner.cancel("snapshot");
    expect(f.frames.size).toBe(0);
    f.owner.beforeMutation();
    f.growAboveControl(); f.owner.request(true); f.flush(16);
    expect(f.writes).toEqual([190]);
    expect(f.controlOffset()).toBe(240);
  });
  test("renewed upward touch interrupts latest and holds and recaptures after bottom arrival or a new direction", () => {
    for (const renewal of ["queued latest", "moving latest", "hold", "bottom", "direction", "new touch"] as const) {
      const f = fixture(() => "smooth");
      f.grow(900); f.move(300); f.owner.pause(); f.owner.cancel();
      f.event("touchstart", { touches: [{ clientY: 100 }] });
      f.event("touchmove", { touches: [{ clientY: 110 }] });
      const field = f.document.createElement("input") as unknown as HTMLElement;
      f.element.append(field);
      if (renewal === "queued latest" || renewal === "moving latest") f.owner.latest();
      if (renewal === "moving latest") { f.flush(0); f.flush(32); expect(f.element.scrollTop).toBeGreaterThan(300); }
      if (renewal === "hold") f.owner.hold(field);
      if (renewal === "bottom") {
        f.move(280); f.event("scroll");
        f.move(600); f.event("scroll"); expect(f.anchor.isPinned()).toBe(true);
      }
      if (renewal === "direction") f.event("touchmove", { touches: [{ clientY: 90 }] });
      if (renewal === "new touch") f.event("touchstart", { touches: [{ clientY: 100 }] });
      const top = f.element.scrollTop;
      const calls: Array<[boolean, boolean | undefined]> = [];
      const measure = f.options.measure;
      f.options.measure = (items, preserve) => { calls.push([items, preserve]); return measure(items, preserve); };
      f.event("touchmove", { touches: [{ clientY: 120 }] });
      expect(calls.filter(([items]) => items)).toEqual([[true, false]]);
      expect(f.anchor.isPinned()).toBe(false);
      expect(f.owner.isHolding(field)).toBe(false);
      expect(f.frames.size).toBe(0);
      f.grow(1000); f.owner.request(true); f.flush(400);
      expect(f.element.scrollTop).toBe(top);
    }
  });

  test("new layout work or a correction renews upward touch intent within the same gesture", () => {
    for (const work of ["request", "correction", "beforeMutation"] as const) {
      const f = fixture();
      f.grow(2000); f.move(500); f.owner.pause(); f.owner.cancel();
      f.event("touchstart", { touches: [{ clientY: 100 }] });
      f.event("touchmove", { touches: [{ clientY: 110 }] });
      f.shift(100); f.grow(2100);
      if (work === "beforeMutation") f.owner.beforeMutation();
      else f.owner.request(true);
      if (work === "correction") f.flush(16);
      const top = f.element.scrollTop;
      const calls: Array<[boolean, boolean | undefined]> = [];
      const measure = f.options.measure;
      f.options.measure = (items, preserve) => { calls.push([items, preserve]); return measure(items, preserve); };
      f.event("touchmove", { touches: [{ clientY: 120 }] });
      expect(calls.filter(([items]) => items)).toEqual([[true, false]]);
      expect(f.frames.size).toBe(0);
      expect(f.anchor.currentAnchor()).toEqual({ itemId: "line", offset: 100 - top });
      f.owner.request(); f.flush(32);
      expect(f.element.scrollTop).toBe(top);
    }
  });

  test("continuous upward touch captures intent once while native movement and momentum keep capturing fresh positions", () => {
    const f = fixture();
    f.grow(2000); f.move(500); f.owner.pause(); f.owner.cancel();
    const calls: Array<[boolean, boolean | undefined]> = [];
    const measure = f.options.measure;
    f.options.measure = (includeItems, preserveAnchor) => {
      calls.push([includeItems, preserveAnchor]);
      return measure(includeItems, preserveAnchor);
    };
    let changes = 0;
    Object.assign(f.options, { onChange: () => changes++ });
    f.event("touchstart", { touches: [{ clientY: 100 }] });
    for (const y of [110, 110, 120, 130]) f.event("touchmove", { touches: [{ clientY: y }] });
    expect(calls.filter(([items]) => items)).toEqual([[true, false]]);
    expect(changes).toBe(1);
    expect(f.anchor.isPinned()).toBe(false);
    for (const [y, top] of [[140, 480], [150, 460]] as const) {
      calls.length = 0;
      f.event("touchmove", { touches: [{ clientY: y }] });
      f.move(top); f.event("scroll");
      expect(calls.filter(([items]) => items)).toEqual([[true, false]]);
      expect(f.anchor.currentAnchor()).toEqual({ itemId: "line", offset: -top });
    }
    f.event("touchend", { touches: [] });
    f.move(440); f.event("scroll");
    f.shift(100); f.grow(2100); f.owner.request(); f.flush(16);
    expect(f.element.scrollTop).toBe(540);
    expect(f.anchor.isPinned()).toBe(false);
  });

  test("paused native movement measures semantic items once and echoes retain the reading anchor", () => {
    for (const delta of [-20, 20]) {
      const f = fixture();
      f.grow(2000); f.move(500); f.owner.pause();
      const calls: Array<[boolean, boolean | undefined]> = [];
      const measure = f.options.measure;
      f.options.measure = (includeItems, preserveAnchor) => {
        calls.push([includeItems, preserveAnchor]);
        return measure(includeItems, preserveAnchor);
      };
      // First movement consumes pending input; the next is native momentum.
      for (const top of [500 + delta, 500 + delta * 2]) {
        calls.length = 0;
        f.move(top); f.event("scroll");
        expect(calls.filter(([includeItems]) => includeItems)).toEqual([[true, false]]);
        expect(f.anchor.currentAnchor()).toEqual({ itemId: "line", offset: -top });
        expect(f.anchor.isPinned()).toBe(false);
        expect(f.writes).toEqual([]);
      }
      f.owner.request(); f.flush(16);
      calls.length = 0;
      f.event("scroll");
      expect(calls.filter(([includeItems]) => includeItems)).toEqual([[true, undefined]]);
      expect(f.anchor.currentAnchor()).toEqual({ itemId: "line", offset: -(500 + delta * 2) });
      f.shift(100); f.grow(2100); f.owner.request(); f.flush(32);
      expect(f.element.scrollTop).toBe(600 + delta * 2);
      expect(f.anchor.isPinned()).toBe(false);
    }
  });

  for (const origin of ["outside", "textarea", "programmatic"] as const) test(`ordinary button focus navigation from ${origin} stays visible through a later render`, () => {
    const f = fixture();
    f.grow(2000); f.move(1000); f.owner.pause();
    f.move(920); f.event("scroll");
    const button = f.document.createElement("button"); f.element.append(button);
    const previous = f.document.createElement(origin === "textarea" ? "textarea" : "button");
    if (origin === "textarea") f.element.append(previous);
    else f.document.body.append(previous);
    let active = previous;
    Object.defineProperty(f.document, "activeElement", { configurable: true, get: () => active });
    stubRect(button, () => ({ top: 1292 - f.element.scrollTop, bottom: 1322 - f.element.scrollTop }));
    if (origin !== "programmatic") f.eventAt(previous, "keydown", { key: "Tab" });
    // LinkeDOM does not perform native focus scrolling; supply that external
    // browser transition, without routing it through a private owner method.
    active = button;
    button.dispatchEvent(new f.document.defaultView!.Event("focusin", { bubbles: true }));
    f.move(1272); f.event("scroll");
    expect(button.getBoundingClientRect().top).toBe(20);
    f.owner.beforeMutation(); f.owner.request(); f.flush(16);
    expect(f.element.scrollTop).toBe(1272);
    expect(button.getBoundingClientRect().bottom).toBeLessThanOrEqual(300);
  });

  for (const origin of ["outside Tab", "textarea Tab", "accessibility"] as const) for (const order of ["before", "after"] as const) test(`active smooth follow yields to downward ${origin} control navigation with focusin ${order} native placement`, () => {
    const f = fixture(() => "smooth");
    stubRect(f.element, () => ({ top: 0, bottom: 300 }));
    const button = f.document.createElement("button");
    const previous = f.document.createElement(origin === "textarea Tab" ? "textarea" : "button");
    f.element.append(button);
    if (origin === "textarea Tab") f.element.append(previous);
    else f.document.body.append(previous);
    let active = previous;
    Object.defineProperty(f.document, "activeElement", { configurable: true, get: () => active });
    stubRect(button, () => ({ top: 850 - f.element.scrollTop, bottom: 880 - f.element.scrollTop }));
    f.owner.request(); f.flush(0);
    f.grow(1186); f.owner.request(true); f.flush(16); f.flush(48);
    expect(f.element.scrollTop).toBeGreaterThan(300);
    expect(button.getBoundingClientRect().top).toBeGreaterThan(300);
    if (origin !== "accessibility") f.eventAt(previous, "keydown", { key: "Tab" });
    active = button;
    if (order === "before") f.eventAt(button, "focusin");
    // LinkeDOM has no native focus reveal. Model the browser's minimal
    // downward placement of this offscreen 850..880 control in a 300px band.
    f.move(580);
    if (order === "after") f.eventAt(button, "focusin");
    f.event("scroll");
    expect(button.getBoundingClientRect().bottom).toBe(300);
    for (const time of [64, 128, 240, 368]) f.flush(time);
    expect(button.getBoundingClientRect().top).toBeGreaterThanOrEqual(0);
    f.owner.beforeMutation(); f.grow(1486); f.owner.request(true);
    for (const time of [400, 480, 720]) f.flush(time);
    expect(button.getBoundingClientRect().top).toBeGreaterThanOrEqual(0);
    expect(button.getBoundingClientRect().bottom).toBeLessThanOrEqual(300);
  });

  for (const visibility of ["offscreen", "partial"] as const) for (const order of ["before", "after"] as const) test(`downward native focus during viewport shrink survives focusin ${order} placement of a ${visibility} control`, () => {
    const f = fixture(() => "smooth");
    stubRect(f.element, () => ({ top: 0, bottom: f.element.clientHeight }));
    const button = f.document.createElement("button"); f.element.append(button);
    let active: Element | null = null;
    Object.defineProperty(f.document, "activeElement", { configurable: true, get: () => active });
    let controlTop = 850;
    stubRect(button, () => ({ top: controlTop - f.element.scrollTop, bottom: controlTop + 30 - f.element.scrollTop }));
    f.owner.request(); f.flush(0);
    f.grow(1186); f.owner.request(true); f.flush(16); f.flush(48);
    expect(f.element.scrollTop).toBeGreaterThan(300);
    if (visibility === "partial") controlTop = f.element.scrollTop + 290;
    expect(button.getBoundingClientRect().bottom).toBeGreaterThan(300);
    if (visibility === "offscreen") expect(button.getBoundingClientRect().top).toBeGreaterThan(300);
    else expect(button.getBoundingClientRect().top).toBeLessThan(300);
    active = button;
    if (order === "before") f.eventAt(button, "focusin");
    // The viewport loses 20px while the browser reveals this previously
    // below-band control. Shrinking the viewport expands the native range;
    // this downward placement is not a range clamp or upward caret offset.
    f.resize(280); f.move(controlTop + 30 - 280);
    if (order === "after") f.eventAt(button, "focusin");
    f.event("scroll");
    expect(button.getBoundingClientRect().bottom).toBe(280);
    for (const time of [64, 128, 240, 368]) f.flush(time);
    const afterMotion = button.getBoundingClientRect().top;
    f.grow(1486); f.owner.request(true); f.flush(400); f.flush(720);
    expect({ afterMotion, afterAppend: button.getBoundingClientRect().top, bottom: button.getBoundingClientRect().bottom })
      .toEqual({ afterMotion: 250, afterAppend: 250, bottom: 280 });
  });

  for (const order of ["before", "after"] as const) test(`resize placement of an already-visible focused control keeps following with focusin ${order}`, () => {
    const f = fixture(() => "smooth");
    stubRect(f.element, () => ({ top: 0, bottom: f.element.clientHeight }));
    const button = f.document.createElement("button"); f.element.append(button);
    Object.defineProperty(f.document, "activeElement", { configurable: true, get: () => button });
    stubRect(button, () => ({ top: 1000 - f.element.scrollTop, bottom: 1030 - f.element.scrollTop }));
    f.grow(1100); f.owner.request(); f.flush(0);
    expect(button.getBoundingClientRect().bottom).toBe(230);
    if (order === "before") f.eventAt(button, "focusin");
    f.resize(280); f.move(820);
    if (order === "after") f.eventAt(button, "focusin");
    f.event("scroll"); f.flush(16);
    f.grow(1486); f.owner.request(true); f.flush(32); f.flush(320);
    expect(f.element.scrollTop).toBe(1206);
    expect(f.anchor.isPinned()).toBe(true);
  });

  test("ordinary focus without native scrolling does not interrupt active smooth follow", () => {
    const f = fixture(() => "smooth");
    const button = f.document.createElement("button"); f.element.append(button);
    Object.defineProperty(f.document, "activeElement", { configurable: true, get: () => button });
    f.owner.request(); f.flush(0);
    f.grow(1186); f.owner.request(true); f.flush(16); f.flush(48);
    f.eventAt(button, "focusin");
    for (const time of [64, 128, 240, 368]) f.flush(time);
    f.grow(1486); f.owner.request(true); f.flush(400); f.flush(720);
    expect(f.element.scrollTop).toBe(1186);
    expect(f.anchor.isPinned()).toBe(true);
  });

  for (const transition of ["native reveal with growth", "growth without movement", "shrink clamp"] as const) test(`focus transition during changed extent: ${transition}`, () => {
    const f = fixture(() => "smooth");
    stubRect(f.element, () => ({ top: 0, bottom: 300 }));
    const button = f.document.createElement("button"); f.element.append(button);
    Object.defineProperty(f.document, "activeElement", { configurable: true, get: () => button });
    const controlTop = transition === "shrink clamp" ? 500 : 850;
    stubRect(button, () => ({ top: controlTop - f.element.scrollTop, bottom: controlTop + 30 - f.element.scrollTop }));
    f.owner.request(); f.flush(0);
    f.grow(1186); f.owner.request(true); f.flush(16); f.flush(48);
    expect(f.element.scrollTop).toBeGreaterThan(300);
    if (transition === "shrink clamp") {
      // Layout clamps the offset, incidentally making an above-band control
      // visible. Focus alone must not reinterpret that clamp as navigation.
      f.grow(700);
    } else {
      // Realizing deferred activity below the control increases the extent
      // during native focus placement, without changing the control's top.
      f.grow(1486);
      if (transition === "native reveal with growth") f.move(580);
    }
    f.eventAt(button, "focusin"); f.event("scroll");
    if (transition === "native reveal with growth") expect(button.getBoundingClientRect().bottom).toBe(300);
    for (const time of [64, 128, 240, 368]) f.flush(time);
    const afterMotion = button.getBoundingClientRect().top;
    f.grow(1786); f.owner.request(true); f.flush(400); f.flush(720);
    if (transition === "native reveal with growth") {
      expect({ afterMotion, afterAppend: button.getBoundingClientRect().top }).toEqual({ afterMotion: 270, afterAppend: 270 });
      expect(f.anchor.isPinned()).toBe(false);
    } else {
      expect(f.anchor.isPinned()).toBe(true);
      expect(f.element.scrollTop).toBe(1486);
    }
  });

  for (const layout of ["content clamp", "viewport clamp", "viewport caret placement"] as const) test(`pending focus observation cannot turn ${layout} into a reader pause`, () => {
    const f = fixture(() => "smooth");
    stubRect(f.element, () => ({ top: 0, bottom: f.element.clientHeight }));
    const button = f.document.createElement("button"); f.element.append(button);
    Object.defineProperty(f.document, "activeElement", { configurable: true, get: () => button });
    const targetTop = layout === "viewport caret placement" ? 780 : 700;
    stubRect(button, () => ({ top: targetTop - f.element.scrollTop, bottom: targetTop + 30 - f.element.scrollTop }));
    f.grow(1100); f.owner.request(); f.flush(0);
    expect(f.element.scrollTop).toBe(800);
    f.eventAt(button, "focusin"); // focus({ preventScroll: true }); no placement.
    expect(f.element.scrollTop).toBe(800);
    if (layout === "content clamp") f.grow(900); // Native range clamp: 800 -> 600.
    else if (layout === "viewport clamp") { f.resize(500); f.move(600); }
    else {
      // Same native viewport/caret offset behavior as the composer-resize
      // regressions: 20px of layout movement, not scrolling to this button.
      f.resize(280); f.move(780);
    }
    f.event("scroll");
    const followingAfterLayoutEvent = f.anchor.isPinned();
    f.flush(16);
    const followingAfterFrame = f.anchor.isPinned();
    f.grow(900 + f.element.clientHeight); f.owner.request(true); f.flush(32); f.flush(320);
    expect({ followingAfterLayoutEvent, followingAfterFrame, afterAppend: f.element.scrollTop }).toEqual({
      followingAfterLayoutEvent: true, followingAfterFrame: true, afterAppend: 900,
    });
    // A later, fresh focus transition still owns actual native movement in
    // the settled viewport; retiring layout evidence is not a focus blanket.
    const next = f.document.createElement("button"); f.element.append(next);
    Object.defineProperty(f.document, "activeElement", { configurable: true, get: () => next });
    stubRect(next, () => ({ top: 1500 - f.element.scrollTop, bottom: 1530 - f.element.scrollTop }));
    f.grow(2100); f.eventAt(next, "focusin");
    f.move(1530 - f.element.clientHeight); f.event("scroll");
    f.flush(352); f.grow(2400); f.owner.request(true); f.flush(384); f.flush(704);
    expect(next.getBoundingClientRect().bottom).toBe(f.element.clientHeight);
    expect(f.anchor.isPinned()).toBe(false);
  });

  test("native focus placement is adopted before a delayed scroll event", () => {
    const f = fixture(() => "smooth");
    stubRect(f.element, () => ({ top: 0, bottom: 300 }));
    const button = f.document.createElement("button"); f.element.append(button);
    Object.defineProperty(f.document, "activeElement", { configurable: true, get: () => button });
    stubRect(button, () => ({ top: 850 - f.element.scrollTop, bottom: 880 - f.element.scrollTop }));
    f.owner.request(); f.flush(0);
    f.grow(1186); f.owner.request(true); f.flush(16); f.flush(48);
    f.eventAt(button, "focusin"); f.move(580); f.flush(64);
    f.event("scroll");
    f.grow(1486); f.owner.request(true); f.flush(80); f.flush(400);
    expect(f.element.scrollTop).toBe(580);
    expect(f.anchor.isPinned()).toBe(false);
  });

  test("offscreen focus without native scrolling expires before later forward progress", () => {
    const f = fixture(() => "smooth");
    stubRect(f.element, () => ({ top: 0, bottom: 300 }));
    const button = f.document.createElement("button"); f.element.append(button);
    Object.defineProperty(f.document, "activeElement", { configurable: true, get: () => button });
    stubRect(button, () => ({ top: 850 - f.element.scrollTop, bottom: 880 - f.element.scrollTop }));
    f.owner.request(); f.flush(0);
    f.grow(1186); f.owner.request(true); f.flush(16); f.flush(48);
    f.eventAt(button, "focusin"); f.flush(64); // focus({ preventScroll: true })
    f.move(800); f.event("scroll");
    for (const time of [96, 160, 240, 368]) f.flush(time);
    expect(f.anchor.isPinned()).toBe(true);
    expect(f.element.scrollTop).toBe(886);
  });

  test("logical reveal waits for reconciliation without spending a premature correction", () => {
    const f = fixture(() => "smooth");
    stubRect(f.element, () => ({ top: 0, bottom: 300 }));
    const old = f.document.createElement("div"), current = f.document.createElement("div");
    f.element.append(old);
    stubRect(current, () => ({ top: 800 - f.element.scrollTop, bottom: 1000 - f.element.scrollTop }));
    let reconciled = false, resolutions = 0;
    f.owner.request(); f.flush(0);
    f.grow(1600); f.owner.request(true); f.flush(16); f.flush(48);
    f.owner.reveal(() => {
      if (!reconciled) return undefined;
      resolutions++;
      return current as unknown as HTMLElement;
    }, { align: "center" });
    const writes = f.writes.length;
    f.flush(64);
    expect(f.writes.length).toBe(writes);
    expect(resolutions).toBe(0);
    old.replaceWith(current); reconciled = true;
    f.owner.flush(80, { rendered: true });
    expect(resolutions).toBe(1);
    expect(current.getBoundingClientRect().top).toBe(50);
    expect(f.writes.length - writes).toBe(1);
    f.owner.request(); f.owner.flush(80); f.flush(96);
    expect(f.writes.length - writes).toBe(1);
    expect(resolutions).toBe(1);
  });

  for (const following of [false, true]) test(`logical request reveal survives passive snapshot replacement while ${following ? "following" : "paused"}`, () => {
    const f = fixture(() => "smooth");
    stubRect(f.element, () => ({ top: 0, bottom: 300 }));
    const old = f.document.createElement("div"), replacement = f.document.createElement("div");
    f.element.append(old);
    stubRect(replacement, () => ({ top: 800 - f.element.scrollTop, bottom: 1000 - f.element.scrollTop }));
    f.grow(1600); f.owner.request(); f.flush(0);
    if (!following) { f.move(300); f.owner.pause(); }
    let current = old, resolutions = 0;
    f.owner.reveal(() => { resolutions++; return current as unknown as HTMLElement; }, { align: "center" });
    f.owner.cancel("snapshot");
    old.replaceWith(replacement); current = replacement;
    f.owner.flush(16, { rendered: true });
    const afterReplacement = replacement.getBoundingClientRect().top;
    f.grow(2000); f.owner.request(true); f.flush(32); f.flush(320);
    expect({ resolutions, afterReplacement, afterLaterOutput: replacement.getBoundingClientRect().top }).toEqual({
      resolutions: 1, afterReplacement: 50, afterLaterOutput: 50,
    });
  });

  test("logical request reveal remains one-shot across successive passive snapshots", () => {
    const f = fixture();
    stubRect(f.element, () => ({ top: 0, bottom: 300 }));
    const card = f.document.createElement("div"); f.element.append(card);
    stubRect(card, () => ({ top: 400 - f.element.scrollTop, bottom: 440 - f.element.scrollTop }));
    let resolutions = 0;
    f.owner.request(); f.flush(0);
    f.owner.reveal(() => { resolutions++; return card as unknown as HTMLElement; }, { align: "center" });
    f.owner.cancel("snapshot"); f.owner.cancel("snapshot");
    expect(f.frames.size).toBe(0);
    f.owner.flush(16, { rendered: true });
    f.owner.cancel("snapshot"); f.owner.request(); f.flush(32);
    expect(resolutions).toBe(1);
    expect(card.getBoundingClientRect().top).toBe(130);
  });

  for (const hold of ["ended by reader scroll", "still active", "detached before the frame"] as const) test(`releasing an answer hold ${hold} keeps queued request navigation`, () => {
    const f = fixture();
    stubRect(f.element, () => ({ top: 0, bottom: 300 }));
    const field = f.document.createElement("input"), card = f.document.createElement("div");
    f.element.append(field, card);
    stubRect(field, () => ({ top: 400 - f.element.scrollTop, bottom: 440 - f.element.scrollTop }));
    stubRect(card, () => ({ top: 800 - f.element.scrollTop, bottom: 840 - f.element.scrollTop }));
    f.grow(1600); f.owner.request(); f.flush(0);
    f.owner.hold(field as unknown as HTMLElement); f.flush(20);
    if (hold === "ended by reader scroll") f.event("wheel", { deltaY: -1 });
    let resolutions = 0;
    f.owner.reveal(() => { resolutions++; return card as unknown as HTMLElement; }, { align: "center" });
    // Focus synchronization after the queued render removed the held field,
    // or the owner's own frame retiring a hold whose field is already gone.
    if (hold === "detached before the frame") field.remove();
    else f.owner.release();
    f.flush(40);
    expect(resolutions).toBe(1);
    expect(card.getBoundingClientRect().top).toBe(130);
  });

  test("releasing a hold still retires its own unserved reveal", () => {
    const f = fixture();
    stubRect(f.element, () => ({ top: 0, bottom: 300 }));
    const field = f.document.createElement("input"); f.element.append(field);
    stubRect(field, () => ({ top: 800 - f.element.scrollTop, bottom: 840 - f.element.scrollTop }));
    f.grow(1600); f.move(100); f.owner.pause();
    const writes = f.writes.length;
    f.owner.hold(field as unknown as HTMLElement);
    f.owner.release(); f.flush(20);
    expect(f.writes.slice(writes)).toEqual([]);
    expect(f.element.scrollTop).toBe(100);
  });

  test("passive snapshot retains a logical reveal through the staged initial-render handshake", () => {
    const f = fixture(() => "smooth");
    stubRect(f.element, () => ({ top: 0, bottom: 300 }));
    const card = f.document.createElement("div"); f.element.append(card);
    stubRect(card, () => ({ top: 800 - f.element.scrollTop, bottom: 1000 - f.element.scrollTop }));
    f.grow(1600); f.owner.restorePosition({ kind: "following" });
    let resolutions = 0;
    f.owner.reveal(() => { resolutions++; return card as unknown as HTMLElement; }, { align: "center" });
    f.owner.cancel("snapshot"); f.owner.flush(16, { rendered: true });
    expect(resolutions).toBe(0);
    expect(f.writes).toEqual([]);
    f.flush(32);
    expect(resolutions).toBe(1);
    expect(f.writes).toEqual([750]);
    expect(card.getBoundingClientRect().top).toBe(50);
  });

  test("passive snapshot clears raw DOM reveals even when their nodes survive", () => {
    const f = fixture();
    stubRect(f.element, () => ({ top: 0, bottom: 300 }));
    const card = f.document.createElement("div"); f.element.append(card);
    stubRect(card, () => ({ top: 450 - f.element.scrollTop, bottom: 470 - f.element.scrollTop }));
    f.grow(900); f.owner.request(); f.flush(0);
    f.move(100); f.owner.pause();
    const writes = f.writes.length;
    f.owner.reveal(card as unknown as HTMLElement, { align: "center" });
    f.owner.cancel("snapshot"); f.owner.flush(16, { rendered: true });
    expect(f.element.scrollTop).toBe(100);
    expect(f.writes.slice(writes)).toEqual([]);
  });

  test("passive snapshot inside a logical resolver retries current DOM without an obsolete write", () => {
    const f = fixture();
    stubRect(f.element, () => ({ top: 0, bottom: 300 }));
    const old = f.document.createElement("div"), current = f.document.createElement("div"); f.element.append(old);
    stubRect(current, () => ({ top: 800 - f.element.scrollTop, bottom: 1000 - f.element.scrollTop }));
    f.grow(1600); f.owner.request(); f.flush(0);
    f.move(300); f.owner.pause();
    let resolutions = 0;
    f.owner.reveal(() => {
      if (++resolutions === 1) {
        f.owner.cancel("snapshot");
        old.replaceWith(current);
        return old as unknown as HTMLElement;
      }
      return current as unknown as HTMLElement;
    }, { align: "center" });
    const writes = f.writes.length;
    f.flush(16);
    expect(f.writes.slice(writes)).toEqual([]);
    f.flush(32);
    f.grow(2000); f.owner.request(true); f.flush(48);
    expect(resolutions).toBe(2);
    expect(f.writes.slice(writes)).toEqual([750]);
    expect(current.getBoundingClientRect().top).toBe(50);
  });

  for (const choice of ["cancel", "wheel", "key", "Latest", "departure", "new reveal"] as const) test(`reentrant ${choice} supersedes a logical resolver across passive cancellation`, () => {
    const f = fixture();
    stubRect(f.element, () => ({ top: 0, bottom: 300 }));
    const old = f.document.createElement("div"), current = f.document.createElement("div"); f.element.append(old, current);
    stubRect(old, () => ({ top: 800 - f.element.scrollTop, bottom: 1000 - f.element.scrollTop }));
    stubRect(current, () => ({ top: 500 - f.element.scrollTop, bottom: 600 - f.element.scrollTop }));
    f.grow(1600); f.owner.request(); f.flush(0);
    f.move(300); f.owner.pause();
    let obsolete = 0, replacement = 0;
    f.owner.reveal(() => {
      obsolete++;
      if (choice === "cancel") f.owner.cancel();
      if (choice === "wheel") f.event("wheel", { deltaY: 4 });
      if (choice === "key") f.event("keydown", { key: "ArrowDown" });
      if (choice === "Latest") f.owner.latest();
      if (choice === "departure") f.owner.restorePosition({ kind: "following" });
      if (choice === "new reveal") f.owner.reveal(() => { replacement++; return current as unknown as HTMLElement; }, { align: "center" });
      f.owner.cancel("snapshot");
      return old as unknown as HTMLElement;
    }, { align: "center" });
    const writes = f.writes.length;
    f.flush(16);
    expect(f.writes.slice(writes)).toEqual([]);
    f.owner.cancel("snapshot"); f.owner.flush(32, { rendered: true }); f.flush(48);
    expect(obsolete).toBe(1);
    expect(replacement).toBe(choice === "new reveal" ? 1 : 0);
    if (choice === "new reveal") expect(current.getBoundingClientRect().top).toBe(100);
  });

  for (const choice of ["wheel", "key", "focus", "Latest", "departure", "cancel"] as const) test(`new ${choice} after passive snapshot cancels a logical request reveal`, () => {
    const f = fixture();
    const card = f.document.createElement("div"), button = f.document.createElement("button"); f.element.append(card, button);
    Object.defineProperty(f.document, "activeElement", { configurable: true, get: () => button });
    f.owner.request(); f.flush(0);
    let resolutions = 0;
    f.owner.reveal(() => { resolutions++; return card as unknown as HTMLElement; });
    f.owner.cancel("snapshot");
    if (choice === "wheel") f.event("wheel", { deltaY: 4 });
    if (choice === "key") f.event("keydown", { key: "ArrowDown" });
    if (choice === "focus") f.eventAt(button, "focusin");
    if (choice === "Latest") f.owner.latest();
    if (choice === "departure") f.owner.restorePosition({ kind: "following" });
    if (choice === "cancel") f.owner.cancel();
    f.owner.cancel("snapshot"); f.owner.flush(16, { rendered: true }); f.flush(32);
    expect(resolutions).toBe(0);
  });

  for (const choice of ["wheel", "key", "touch", "pointer", "focus", "native scroll", "Latest", "pause", "restore", "cancel"] as const) test(`new ${choice} cancels an unresolved logical reveal`, () => {
    const f = fixture(() => "smooth");
    const card = f.document.createElement("div"), button = f.document.createElement("button");
    f.element.append(card, button);
    let resolutions = 0;
    f.owner.request(); f.flush(0);
    f.grow(1186); f.owner.request(true); f.flush(16); f.flush(48);
    f.owner.reveal(() => { resolutions++; return card as unknown as HTMLElement; });
    if (choice === "wheel") f.event("wheel", { deltaY: 4 });
    if (choice === "key") f.event("keydown", { key: "ArrowDown" });
    if (choice === "touch") f.event("touchstart", { touches: [{ clientY: 100 }] });
    if (choice === "pointer") f.event("pointerdown", { pointerType: "mouse", clientX: 100 });
    if (choice === "focus") f.eventAt(button, "focusin");
    if (choice === "native scroll") { f.move(f.element.scrollTop + 4); f.event("scroll"); }
    if (choice === "Latest") f.owner.latest();
    if (choice === "pause") f.owner.pause();
    if (choice === "restore") f.owner.restorePosition({ kind: "following" });
    if (choice === "cancel") f.owner.cancel();
    f.flush(64); f.owner.flush(80, { rendered: true }); f.flush(96);
    expect(resolutions).toBe(0);
  });

  test("native focus placement preserves the actual-render restoration handshake", () => {
    const f = fixture(() => "smooth");
    stubRect(f.element, () => ({ top: 0, bottom: 300 }));
    const button = f.document.createElement("button"); f.element.append(button);
    Object.defineProperty(f.document, "activeElement", { configurable: true, get: () => button });
    stubRect(button, () => ({ top: 850 - f.element.scrollTop, bottom: 880 - f.element.scrollTop }));
    f.grow(1186); f.owner.restorePosition({ kind: "following" });
    f.eventAt(button, "focusin"); f.move(580);
    f.owner.flush(64, { rendered: true });
    f.owner.beforeMutation(); f.shift(50); f.grow(1486); f.owner.request(true); f.flush(80);
    expect(f.element.scrollTop).toBe(630);
    expect(f.anchor.isPinned()).toBe(false);
  });

  for (const height of [200, 500]) test(`centered request reveal of a ${height}px card interrupts follow and stays visible`, () => {
    const f = fixture(() => "smooth");
    stubRect(f.element, () => ({ top: 0, bottom: 300 }));
    const card = f.document.createElement("div"); f.element.append(card);
    stubRect(card, () => ({ top: 800 - f.element.scrollTop, bottom: 800 + height - f.element.scrollTop }));
    f.owner.request(); f.flush(0);
    f.grow(1600); f.owner.request(true); f.flush(16); f.flush(48);
    f.owner.reveal(card as unknown as HTMLElement, { align: "center" }); f.flush(64);
    const expectedTop = height > 300 ? 0 : 50;
    expect(card.getBoundingClientRect().top).toBe(expectedTop);
    f.grow(2000); f.owner.request(true); f.flush(80); f.flush(400);
    expect(card.getBoundingClientRect().top).toBe(expectedTop);
    expect(f.anchor.isPinned()).toBe(false);
  });

  for (const moving of [false, true]) test(`downwheel with an offscreen focused button keeps ${moving ? "moving" : "pending"} follow`, () => {
    const f = fixture(() => "smooth");
    stubRect(f.element, () => ({ top: 0, bottom: 300 }));
    const button = f.document.createElement("button"); f.element.append(button);
    Object.defineProperty(f.document, "activeElement", { configurable: true, get: () => button });
    stubRect(button, () => ({ top: 850 - f.element.scrollTop, bottom: 880 - f.element.scrollTop }));
    f.owner.request(); f.flush(0);
    f.grow(1186); f.owner.request(true);
    if (moving) { f.flush(16); f.flush(48); }
    f.eventAt(button, "focusin");
    f.eventAt(button, "wheel", { deltaY: 400 });
    f.move(800); f.event("scroll");
    for (const time of [64, 128, 240, 368]) f.flush(time);
    expect(f.anchor.isPinned()).toBe(true);
    expect(f.element.scrollTop).toBe(886);
  });

  test("nested focus navigation pauses only its owner during active smooth follow", () => {
    const parent = fixture(() => "smooth"), child = fixture(() => "smooth");
    parent.element.append(child.element);
    stubRect(child.element, () => ({ top: 0, bottom: 300 }));
    const button = child.document.createElement("button"); child.element.append(button);
    for (const document of [parent.document, child.document]) {
      Object.defineProperty(document, "activeElement", { configurable: true, get: () => button });
    }
    stubRect(button, () => ({ top: 850 - child.element.scrollTop, bottom: 880 - child.element.scrollTop }));
    for (const f of [parent, child]) {
      f.owner.request(); f.flush(0);
      f.grow(1186); f.owner.request(true); f.flush(16); f.flush(48);
    }
    child.eventAt(button, "focusin");
    child.move(580); child.event("scroll");
    for (const f of [parent, child]) {
      for (const time of [64, 128, 240, 368]) f.flush(time);
      f.grow(1486); f.owner.request(true); f.flush(400); f.flush(720);
    }
    expect(child.anchor.isPinned()).toBe(false);
    expect(button.getBoundingClientRect().bottom).toBe(300);
    expect(parent.anchor.isPinned()).toBe(true);
    expect(parent.element.scrollTop).toBe(1186);
  });

  // The diagnosed pre-click reveal was navigation to an offscreen control,
  // not a shell mutation. Unrelated input cannot change later focus policy.
  for (const input of ["Tab", "Space", "cancelled wheel"] as const) test(`non-scrolling ${input} does not prevent later legitimate button focus navigation`, () => {
    const f = fixture();
    f.grow(2000); f.move(1000); f.owner.pause();
    f.move(920); f.event("scroll");
    const button = f.document.createElement("button"); f.element.append(button);
    Object.defineProperty(f.document, "activeElement", { configurable: true, get: () => button });
    const event = Object.assign(new f.document.defaultView!.Event(input === "cancelled wheel" ? "wheel" : "keydown", { bubbles: true, cancelable: true }),
      input === "cancelled wheel" ? { deltaY: 20 } : { key: input === "Space" ? " " : "Tab" });
    if (input === "cancelled wheel") event.preventDefault();
    button.dispatchEvent(event);
    // No movement or scrollend follows the unrelated input. Focus navigation
    // must still be adopted rather than inferred from a latched input flag.
    f.move(1272); f.event("scroll");
    f.owner.beforeMutation();
    f.owner.request(); f.flush(16);
    expect(f.element.scrollTop).toBe(1272);
  });

  for (const input of ["wheel", "touch", "keyboard", "scrollbar"] as const) test(`${input} reading movement and subsequent button focus navigation remain authoritative`, () => {
    const f = fixture();
    f.grow(2000); f.move(1000); f.owner.pause();
    f.move(920); f.event("scroll");
    const button = f.document.createElement("button"); f.element.append(button);
    Object.defineProperty(f.document, "activeElement", { configurable: true, get: () => button });
    if (input === "wheel") f.event("wheel", { deltaY: 20 });
    else if (input === "touch") {
      f.event("touchstart", { touches: [{ clientY: 100 }] });
      f.event("touchmove", { touches: [{ clientY: 80 }] });
    } else if (input === "keyboard") f.event("keydown", { key: "ArrowDown" });
    else {
      stubRect(f.element, () => ({ top: 0, bottom: 300, left: 0, right: 116 }));
      Object.defineProperties(f.element, { clientLeft: { value: 0 }, clientWidth: { value: 100 } });
      f.event("pointerdown", { pointerType: "mouse", clientX: 108 });
    }
    f.move(940); f.event("scroll");
    f.owner.request(); f.flush(16);
    expect(f.element.scrollTop).toBe(940);
    // Momentum belongs to that gesture as well, not to the focused control.
    f.move(960); f.event("scroll");
    f.owner.request(); f.flush(32);
    expect(f.element.scrollTop).toBe(960);
    f.event("scrollend");
    f.move(1272); f.event("scroll");
    f.owner.beforeMutation();
    f.owner.request(); f.flush(48);
    expect(f.element.scrollTop).toBe(1272);
  });

  for (const delta of [-20, 4]) test(`${delta < 0 ? "upward" : "downward"} reader movement selects a fresh fine location while correction echoes retain it`, () => {
    const { document, window } = parseHTML("<html><body><div></div></body></html>");
    const element = document.querySelector("div")! as unknown as HTMLElement;
    let top = 1000, moved = false, rewrapped = false;
    Object.defineProperties(element, {
      scrollTop: { get: () => top, set: value => { top = value; } },
      clientHeight: { get: () => 400 }, scrollHeight: { get: () => 12000 },
    });
    const anchor = new TimelineAnchorController();
    anchor.restore({ itemId: "row", offset: -1000, content: { key: "old-character", offset: 0 } });
    const owner = new CoordinatedScrollOwner(element, {
      anchor,
      measure: (includeItems, preserveAnchor = true) => {
        const old = { key: "old-character", top: (rewrapped ? 900 : 1000) - top, bottom: (rewrapped ? 900 : 1000) - top + 20 };
        const fresh = { key: moved ? "new-character" : "old-character", top: rewrapped ? 900 - top : 0, bottom: rewrapped ? 920 - top : 20 };
        return { scrollTop: top, clientHeight: 400, scrollHeight: 12000,
          items: includeItems ? [{ id: "row", top: -top, bottom: 12000 - top,
            content: preserveAnchor && moved && anchor.currentAnchor()?.content?.key === old.key ? [old, fresh] : [fresh] }] : [] };
      },
      requestFrame: () => 1, cancelFrame() {},
    });
    disposals.push(() => owner.dispose());
    const scroll = () => element.dispatchEvent(new window.Event("scroll"));
    scroll();
    expect(anchor.currentAnchor()?.content?.key).toBe("old-character");
    if (delta < 0) element.dispatchEvent(Object.assign(new window.Event("wheel"), { deltaY: delta }));
    top += delta; moved = true; scroll();
    rewrapped = true;
    owner.request(); owner.flush(16);
    expect(top).toBe(900);
    scroll();
    expect(anchor.currentAnchor()?.content?.key).toBe("new-character");
  });

  test("forward reader progress does not restart the layout catch-up deadline", () => {
    const f = fixture(() => "smooth");
    f.owner.request(); f.flush(0);
    f.grow(1186); f.owner.request(true); f.flush(16); f.flush(128);
    f.event("wheel", { deltaY: 4 });
    f.move(f.element.scrollTop + 4); f.event("scroll");
    f.flush(160); f.flush(316);
    expect(f.anchor.isPinned()).toBe(true);
    expect(886 - f.element.scrollTop).toBeLessThanOrEqual(2);
    expect(f.frames.size).toBe(0);
  });
  for (const moving of [false, true]) test(`downward reader progress during ${moving ? "moving" : "pending"} catch-up keeps following without pulling backward`, () => {
    const f = fixture(() => "smooth");
    f.owner.request(); f.flush(0);
    f.grow(1186); f.owner.request(true);
    if (moving) {
      f.flush(16); f.flush(48);
      expect(f.element.scrollTop).toBeGreaterThan(300);
    }
    expect(f.element.scrollTop).toBeLessThan(800);
    f.event("wheel", { deltaY: 400 });
    f.move(800); f.event("scroll");
    expect(f.anchor.isPinned()).toBe(true);
    for (const timestamp of [64, 96, 160, 240, 304, 368]) {
      f.flush(timestamp);
      expect(f.element.scrollTop).toBeGreaterThanOrEqual(800);
    }
    expect(f.element.scrollTop).toBe(886);
    expect(f.anchor.isPinned()).toBe(true);
  });
  for (const end of ["release", "detach"] as const) test(`${end} restores a held follow position directly even when streaming motion is smooth`, () => {
    const f = fixture(() => "smooth");
    stubRect(f.element, () => ({ top: 0, bottom: 300 }));
    const field = f.document.createElement("input"); f.element.append(field);
    stubRect(field, () => ({ top: 450 - f.element.scrollTop, bottom: 470 - f.element.scrollTop }));
    f.owner.request(); f.flush(0);
    f.owner.hold(field as unknown as HTMLElement); f.flush(16);
    expect(f.element.scrollTop).toBe(170);
    const before = f.writes.length;
    if (end === "release") f.owner.release();
    else { field.remove(); f.owner.request(); }
    f.flush(32);
    expect(f.element.scrollTop).toBe(300);
    expect(f.writes.length - before).toBe(1);
    expect(f.frames.size).toBe(0);
  });
  test("restoring a missing reading anchor places its latest fallback immediately", () => {
    const f = fixture(() => "smooth");
    f.owner.request(); f.flush(0);
    f.grow(900); f.owner.request(true); f.flush(16); f.flush(48);
    f.anchor.restore({ itemId: "removed", offset: 0 });
    f.owner.request(); f.flush(64);
    expect(f.element.scrollTop).toBe(600);
    expect(f.frames.size).toBe(0);
    expect(f.anchor.isPinned()).toBe(true);
  });
  test("arriving at bottom during smooth following does not pull the reader backward", () => {
    const f = fixture(() => "smooth");
    f.owner.request(); f.flush(0);
    f.grow(1186); f.owner.request(true); f.flush(16); f.flush(48);
    f.move(886); f.event("scroll"); f.flush(64);
    expect(f.element.scrollTop).toBe(886);
    expect(f.anchor.isPinned()).toBe(true);
    expect(f.frames.size).toBe(0);
  });
  test("initial latest and restored reading positions are immediate without disabling later smooth following", () => {
    const f = fixture(() => "smooth");
    f.move(100); f.owner.restorePosition({ kind: "following" });
    f.owner.flush(-16, { rendered: true }); f.flush(0);
    expect(f.element.scrollTop).toBe(300);
    expect(f.frames.size).toBe(0);
    f.grow(1186); f.owner.request(true); f.flush(16); f.flush(48);
    expect(f.element.scrollTop).toBeGreaterThan(300);
    expect(f.element.scrollTop).toBeLessThan(886);
    f.anchor.restore({ itemId: "line", offset: -100 });
    f.owner.request(); f.flush(64);
    expect(f.element.scrollTop).toBe(100);
    expect(f.anchor.isPinned()).toBe(false);
    expect(f.frames.size).toBe(0);
  });
  test("snapshot cancellation retains only an unconsumed instant placement across replacements", () => {
    const f = fixture(() => "smooth");
    f.move(0); f.owner.restorePosition({ kind: "following" });
    f.owner.flush(-16, { rendered: true });
    f.owner.cancel("snapshot");
    f.owner.cancel("snapshot");
    expect(f.frames.size).toBe(0);
    expect(f.writes).toEqual([]);
    f.grow(900); f.owner.request(); f.flush(0);
    expect(f.element.scrollTop).toBe(600);
    expect(f.writes).toEqual([600]);
    // Once consumed, replacement cancellation must not invent another instant
    // placement: ordinary subsequent output still follows smoothly.
    f.grow(1200); f.owner.cancel("snapshot");
    f.owner.request(true); f.flush(16); f.flush(48);
    expect(f.element.scrollTop).toBeGreaterThan(600);
    expect(f.element.scrollTop).toBeLessThan(900);
  });
  test("ordinary cancellation clears an unconsumed instant placement", () => {
    const f = fixture(() => "smooth");
    f.owner.request(); f.flush(-32);
    f.move(0); f.owner.restorePosition({ kind: "following" });
    f.owner.flush(-16, { rendered: true }); f.owner.cancel();
    f.owner.cancel("snapshot");
    f.owner.request(); f.flush(0); f.flush(32);
    expect(f.element.scrollTop).toBeGreaterThan(0);
    expect(f.element.scrollTop).toBeLessThan(300);
  });
  test("hiding retires the first placement frame but reopening still places directly", () => {
    const f = fixture(() => "smooth");
    f.owner.request(); f.flush(0); // A reused scrollport has already followed a previous view.
    f.owner.restorePosition({ kind: "following" });
    f.grow(900);
    f.owner.flush(16, { rendered: true });
    expect(f.frames.size).toBe(1);
    f.hide();
    f.owner.cancel("hidden");
    expect(f.frames.size).toBe(0);
    f.flush(32);
    expect(f.element.scrollTop).toBe(300);
    expect(f.writes).toEqual([]);
    f.show();
    f.owner.flush(48, { rendered: true });
    expect(f.element.scrollTop).toBe(600);
    expect(f.writes).toEqual([600]);
  });
  test("reader pause cancels initial placement and snapshot cancellation cannot repin it", () => {
    const f = fixture(() => "smooth");
    f.move(100); f.owner.restorePosition({ kind: "following" });
    f.owner.flush(-16, { rendered: true }); f.owner.pause();
    f.owner.cancel("snapshot");
    f.grow(900); f.owner.request(true); f.flush(0); f.flush(32);
    expect(f.anchor.isPinned()).toBe(false);
    expect(f.element.scrollTop).toBe(100);
    expect(f.writes).toEqual([]);
  });
  test("snapshot cancellation without pending placement does not invent instant following", () => {
    const f = fixture(() => "smooth");
    f.owner.request(); f.flush(0);
    f.grow(900);
    f.owner.cancel("snapshot");
    f.owner.cancel("snapshot");
    f.owner.request(true); f.flush(16); f.flush(48);
    expect(f.element.scrollTop).toBeGreaterThan(300);
    expect(f.element.scrollTop).toBeLessThan(600);
  });
  test("a held control interrupts smooth following with one immediate write", () => {
    const f = fixture(() => "smooth");
    stubRect(f.element, () => ({ top: 0, bottom: 300 }));
    const field = f.document.createElement("input"); f.element.append(field);
    stubRect(field, () => ({ top: 1000 - f.element.scrollTop, bottom: 1020 - f.element.scrollTop }));
    f.owner.request(); f.flush(0);
    f.grow(1186); f.owner.request(true); f.flush(16); f.flush(48);
    const writesBefore = f.writes.length;
    f.owner.hold(field as unknown as HTMLElement); f.flush(64);
    expect(f.element.scrollTop).toBe(720);
    expect(f.writes.length - writesBefore).toBe(1);
    expect(f.frames.size).toBe(0);
    f.owner.request(true); f.flush(80);
    expect(f.element.scrollTop).toBe(720);
  });
  test("disposing a moving follow retires its queued frames and future writes", () => {
    const f = fixture(() => "smooth");
    f.owner.request(); f.flush(0);
    f.grow(1186); f.owner.request(true); f.flush(16); f.flush(48);
    expect(f.element.scrollTop).toBeGreaterThan(300);
    expect(f.frames.size).toBe(1);
    const writesBefore = f.writes.length;
    f.owner.dispose();
    expect(f.frames.size).toBe(0);
    f.flush(400); f.owner.request(true); f.owner.latest(); f.owner.flush(416);
    expect(f.writes.length).toBe(writesBefore);
  });
  test("switching to instant motion finishes an active follow on its next frame", () => {
    let motion: "smooth" | "instant" = "smooth";
    const f = fixture(() => motion);
    f.owner.request(); f.flush(0);
    f.grow(1186); f.owner.request(true); f.flush(16); f.flush(48);
    expect(f.element.scrollTop).toBeGreaterThan(300);
    expect(f.element.scrollTop).toBeLessThan(886);
    motion = "instant";
    const writesBefore = f.writes.length;
    f.flush(64);
    expect(f.element.scrollTop).toBe(886);
    expect(f.writes.length - writesBefore).toBe(1);
    expect(f.frames.size).toBe(0);
    f.flush(400);
    expect(f.writes.length - writesBefore).toBe(1);
  });
  test("upward wheel, touch, and key input cancel both pending and moving smooth latest requests", () => {
    for (const gesture of ["wheel", "touch", "key"] as const) {
      for (const moving of [false, true]) {
        const f = fixture(() => "smooth");
        f.move(100); f.owner.pause(); f.owner.latest();
        if (moving) {
          f.flush(0); f.flush(32);
          expect(f.element.scrollTop).toBeGreaterThan(100);
          expect(f.element.scrollTop).toBeLessThan(300);
        }
        const stopped = f.element.scrollTop;
        if (gesture === "wheel") f.event("wheel", { deltaY: -4 });
        if (gesture === "touch") {
          f.event("touchstart", { touches: [{ clientY: 100 }] });
          f.event("touchmove", { touches: [{ clientY: 120 }] });
        }
        if (gesture === "key") f.event("keydown", { key: "PageUp" });
        expect(f.frames.size).toBe(0);
        expect(f.anchor.isPinned()).toBe(false);
        f.grow(900); f.owner.request(true); f.flush(400);
        expect(f.element.scrollTop).toBe(stopped);
        expect(f.anchor.isPinned()).toBe(false);
      }
    }
  });
  test("a growing stream retargets without reversing and settles within 300ms of its last layout update", () => {
    const f = fixture(() => "smooth");
    f.owner.request(); f.flush(0);
    let previous = 300;
    for (let timestamp = 16; timestamp <= 640; timestamp += 16) {
      if (timestamp <= 320) { f.grow(600 + timestamp * 2); f.owner.request(true); }
      const writesBefore = f.writes.length;
      f.flush(timestamp);
      expect(f.writes.length - writesBefore).toBeLessThanOrEqual(1);
      expect(f.element.scrollTop).toBeGreaterThanOrEqual(previous);
      if (timestamp === 320) {
        expect(f.element.scrollTop).toBeGreaterThan(300);
        expect(f.element.scrollTop).toBeLessThan(940);
      }
      if (timestamp === 608) expect(f.element.scrollTop).toBe(940);
      previous = f.element.scrollTop;
      f.event("scroll");
      expect(f.anchor.isPinned()).toBe(true);
    }
  });
  test("following a streamed append moves across frames and reaches bottom within 300ms", () => {
    const f = fixture(() => "smooth");
    f.owner.request(); f.flush(0);
    expect(f.element.scrollTop).toBe(300);

    // A streamed layout adds 586px below the reader. Sample the actual scroll
    // position, not animation state: following must not teleport to the end.
    f.grow(1186); f.owner.request(true);
    const positions: number[] = [];
    for (const timestamp of [...Array.from({ length: 18 }, (_, index) => (index + 1) * 16), 300]) {
      const writesBefore = f.writes.length;
      f.flush(timestamp);
      expect(f.writes.length - writesBefore).toBeLessThanOrEqual(1);
      positions.push(f.element.scrollTop);
      // Browsers report programmatic writes through the same public event seam.
      f.event("scroll");
    }

    expect(positions[0]).toBeLessThan(886);
    expect(new Set(positions.filter(top => top > 300 && top < 886)).size).toBeGreaterThanOrEqual(2);
    for (let index = 1; index < positions.length; index++) {
      expect(positions[index]).toBeGreaterThanOrEqual(positions[index - 1]!);
    }
    expect(f.element.scrollTop).toBe(886);
  });
  for (const end of ["release", "cancel", "latest", "pause", "detach"] as const) test(`hold identity query after ${end}`, () => {
    const f = fixture();
    const field = f.document.createElement("input") as unknown as HTMLElement;
    const other = f.document.createElement("input") as unknown as HTMLElement;
    f.element.append(field, other);
    expect(f.owner.isHolding(field)).toBe(false);
    f.owner.hold(field);
    expect(f.owner.isHolding(field)).toBe(true);
    expect(f.owner.isHolding(other)).toBe(false);
    if (end === "detach") field.remove();
    else f.owner[end]();
    expect(f.owner.isHolding(field)).toBe(false);
  });
  for (const pinned of [true, false]) test(`answer release preserves original following=${pinned}`, () => {
    const f = fixture();
    if (!pinned) f.owner.pause();
    stubRect(f.element, () => ({ top: 0, bottom: 300 }));
    const field = f.document.createElement("input"); f.element.append(field);
    stubRect(field, () => ({ top: 450 - f.element.scrollTop, bottom: 470 - f.element.scrollTop }));
    f.owner.hold(field as unknown as HTMLElement); f.flush();
    expect(f.element.scrollTop).toBe(170);
    f.owner.release();
    f.grow(470); f.event("scroll"); f.owner.request(); f.flush();
    f.grow(800); f.owner.request(true); f.flush();
    expect(f.anchor.isPinned()).toBe(pinned);
    expect(f.element.scrollTop).toBe(pinned ? 500 : 170);
  });
  for (const type of ["radio", "checkbox"]) test(`${type} drags pause following`, () => {
    const f = fixture();
    const field = f.document.createElement("input"); field.setAttribute("type", type); f.element.append(field);
    f.owner.latest();
    f.eventAt(field, "touchstart", { touches: [{ clientY: 100 }] });
    f.eventAt(field, "touchmove", { touches: [{ clientY: 140 }] });
    expect(f.anchor.isPinned()).toBe(false);
    expect(f.frames.size).toBe(0);
  });
  for (const action of ["cancel", "pause"] as const) test(`${action} ends the hold without stale follow restoration`, () => {
    const f = fixture();
    stubRect(f.element, () => ({ top: 0, bottom: 300 }));
    const field = f.document.createElement("input"); f.element.append(field);
    stubRect(field, () => ({ top: 450 - f.element.scrollTop, bottom: 470 - f.element.scrollTop }));
    f.owner.hold(field as unknown as HTMLElement); f.flush();
    f.owner[action]();
    expect(f.frames.size).toBe(0);
    f.owner.beforeMutation("line");
    f.owner.release();
    f.grow(800); f.owner.request(true); f.flush();
    expect(f.anchor.isPinned()).toBe(action === "cancel");
    expect(f.element.scrollTop).toBe(action === "cancel" ? 500 : 170);
  });
  for (const end of ["latest", "detach", "release"] as const) test(`${end} retires the held target and pending reveal`, () => {
    const f = fixture();
    stubRect(f.element, () => ({ top: 0, bottom: 300 }));
    const field = f.document.createElement("input"); f.element.append(field);
    stubRect(field, () => ({ top: 450 - f.element.scrollTop, bottom: 470 - f.element.scrollTop }));
    f.owner.hold(field as unknown as HTMLElement); f.flush();
    f.move(100); f.event("scroll");
    if (end === "detach") field.remove();
    else f.owner[end]();
    f.flush();
    expect(f.element.scrollTop).toBe(300);
    f.move(80); f.event("scroll");
    expect(f.anchor.isPinned()).toBe(false);
    expect(f.frames.size).toBe(0);
    expect(f.element.scrollTop).toBe(80);
  });
  test("upward scrolling without a wheel event still pauses when revealing content changes the extent", () => {
    const f = fixture();
    f.grow(800);
    f.move(100);
    f.event("scroll");
    expect(f.anchor.isPinned()).toBe(false);
    f.owner.request(true);
    f.flush();
    expect(f.element.scrollTop).toBe(100);
    expect(f.anchor.hasUnseen()).toBe(true);
  });
  test("explicit latest survives native viewport-resize scrolling after composer submission", () => {
    const f = fixture();
    // Replay the browser's event ordering: Send has explicitly resumed
    // following, then its composer/dock resize moves the native scroll offset
    // upward without any wheel, touch, scrollbar or keyboard input.
    f.resize(606); f.grow(1608); f.owner.latest(); f.flush();
    expect(f.element.scrollTop).toBe(1002);
    f.resize(568); f.move(982); f.event("scroll");
    expect(f.anchor.isPinned()).toBe(true);
    expect(f.frames.size).toBe(1);
    f.flush();
    expect(f.element.scrollTop).toBe(1040);
    expect(f.writes).toEqual([1002, 1040]);
  });
  for (const gesture of ["wheel", "touch", "keyboard", "scrollbar"] as const) test(`${gesture} upward intent wins over a simultaneous viewport resize`, () => {
    const f = fixture();
    f.resize(606); f.grow(1608); f.owner.latest(); f.flush();
    if (gesture === "wheel") f.event("wheel", { deltaY: -20 });
    if (gesture === "touch") { f.event("touchstart", { touches: [{ clientY: 100 }] }); f.event("touchmove", { touches: [{ clientY: 120 }] }); }
    if (gesture === "keyboard") f.event("keydown", { key: "PageUp" });
    if (gesture === "scrollbar") {
      Object.defineProperties(f.element, { clientWidth: { value: 200 }, clientLeft: { value: 0 } });
      Object.defineProperty(f.element, "getBoundingClientRect", { value: () => ({ left: 0, right: 216 }) });
      f.event("pointerdown", { pointerType: "mouse", clientX: 208 });
    }
    f.resize(568); f.move(982); f.event("scroll"); f.owner.request(true); f.flush();
    expect(f.anchor.isPinned()).toBe(false);
    expect(f.element.scrollTop).toBe(982);
  });
  test("remote dock resizing preserves the paused semantic anchor instead of resuming following", () => {
    const f = fixture();
    f.resize(606); f.grow(1686); f.move(377); f.owner.pause(); f.owner.request(); f.flush();
    f.resize(568); f.grow(1608); f.owner.request(true); f.flush();
    expect(f.anchor.isPinned()).toBe(false);
    expect(f.anchor.hasUnseen()).toBe(true);
    expect(f.element.scrollTop).toBe(377);
  });
  test("only native scrollbar gutters, not content clicks, interrupt pinned resize following", () => {
    const f = fixture();
    Object.defineProperties(f.element, { clientWidth: { value: 200 }, clientLeft: { value: 16 } });
    Object.defineProperty(f.element, "getBoundingClientRect", { value: () => ({ left: 0, right: 216 }) });
    f.owner.latest(); f.flush();
    f.event("pointerdown", { pointerType: "mouse", clientX: 100 });
    expect(f.anchor.isPinned()).toBe(true);
    f.event("pointerdown", { pointerType: "touch", clientX: 8 });
    expect(f.anchor.isPinned()).toBe(true);
    // A native left-side scrollbar (e.g. RTL) owns the same explicit intent.
    f.event("pointerdown", { pointerType: "mouse", clientX: 8 });
    expect(f.anchor.isPinned()).toBe(false);
    f.owner.dispose(); f.owner.latest();
    f.anchor.jumpToLatest({ scrollTop: 300, clientHeight: 300, scrollHeight: 600, items: [] });
    f.event("pointerdown", { pointerType: "mouse", clientX: 8 });
    expect(f.anchor.isPinned()).toBe(true);
  });
  test("an unconsumed upward gesture cannot replace the reading anchor on a later clamp", () => {
    const f = fixture();
    f.move(240); f.owner.pause();
    f.grow(400); f.event("scroll"); f.owner.request(); f.flush();
    expect(f.element.scrollTop).toBe(100);
    expect(f.anchor.isPinned()).toBe(false);
    f.grow(600); f.owner.request(); f.flush();
    expect(f.element.scrollTop).toBe(240);
  });
  test("a correction retires earlier upward intent before a downward arrival", () => {
    const f = fixture();
    f.move(200); f.owner.pause(); f.owner.request(); f.flush();
    f.move(300); f.event("scroll");
    expect(f.anchor.isPinned()).toBe(true);
  });
  test("cancelling transient upward intent permits the first downward arrival after explicit positioning", () => {
    const f = fixture();
    f.event("keydown", { key: "Home" });
    f.owner.cancel();
    f.anchor.restore({ itemId: "line", offset: 0 });
    f.owner.request(); f.flush(); f.event("scroll");
    expect(f.anchor.isPinned()).toBe(false);
    f.event("wheel", { deltaY: 300 }); f.move(300); f.event("scroll");
    expect(f.anchor.isPinned()).toBe(true);
  });
  test("hide cancellation clears only transient intent, preserving the paused anchor on return", () => {
    const f = fixture();
    f.move(100); f.owner.pause(); f.owner.cancel(); f.hide();
    f.show(); f.owner.request(); f.flush();
    expect(f.anchor.isPinned()).toBe(false);
    f.event("wheel", { deltaY: 200 }); f.move(300); f.event("scroll");
    expect(f.anchor.isPinned()).toBe(true);
  });
  test("coalesces sources, reads final geometry, and preserves horizontal position", () => {
    const f = fixture();
    f.element.scrollLeft = 27;
    f.owner.request(true); f.owner.request(); f.grow(700); f.owner.request(); f.grow(800);
    expect(f.frames.size).toBe(1);
    f.flush();
    expect(f.writes).toEqual([500]);
    expect(f.element.scrollLeft).toBe(27);
    f.event("scroll"); f.owner.request(); f.flush();
    expect(f.writes).toEqual([500]);
  });
  test("an upward wheel cancels a latest correction before the default scroll", () => {
    const f = fixture();
    f.owner.pause(); f.move(200); f.event("scroll");
    f.owner.latest();
    f.event("wheel", { deltaY: -4 });
    expect(f.frames.size).toBe(0);
    expect(f.anchor.isPinned()).toBe(false);
    f.move(196); f.event("scroll"); f.grow(800); f.owner.request(true); f.flush();
    expect(f.element.scrollTop).toBe(196);
    expect(f.anchor.hasUnseen()).toBe(true);
  });
  test("touch and keyboard upward intent cancel pending frames", () => {
    const f = fixture();
    f.owner.latest();
    f.event("touchstart", { touches: [{ clientY: 100 }] });
    f.event("touchmove", { touches: [{ clientY: 104 }] });
    expect(f.anchor.isPinned()).toBe(false);
    expect(f.frames.size).toBe(0);
    f.owner.latest(); f.event("keydown", { key: "PageUp" });
    expect(f.anchor.isPinned()).toBe(false);
    expect(f.frames.size).toBe(0);
  });
  test("a touch drag that content consumed (a zoomed visual panning) does not pause following", () => {
    const f = fixture();
    const media = f.document.createElement("span");
    f.element.append(media);
    // As the inline zoom controller does once it owns the touch sequence.
    media.addEventListener("touchmove", event => consumeForZoom(event));
    f.owner.latest();
    const touch = (name: string, clientY: number) => {
      const event = Object.assign(new f.document.defaultView!.Event(name, { bubbles: true, cancelable: true }), { touches: [{ clientY }] });
      media.dispatchEvent(event as unknown as Event);
    };
    touch("touchstart", 100);
    touch("touchmove", 140);
    touch("touchmove", 180);
    expect(f.anchor.isPinned()).toBe(true);
    expect(f.frames.size).toBe(1);
    // The same drag left to the browser scrolls the transcript up.
    f.event("touchstart", { touches: [{ clientY: 100 }] });
    f.event("touchmove", { touches: [{ clientY: 140 }] });
    expect(f.anchor.isPinned()).toBe(false);
  });
  test("a key that content consumed (a zoomed visual panning) does not pause following", () => {
    const f = fixture();
    const media = f.document.createElement("span");
    f.element.append(media);
    // As the inline zoom controller does for an arrow key on zoomed media.
    media.addEventListener("keydown", event => consumeForZoom(event));
    f.owner.latest();
    for (const key of ["ArrowUp", "PageUp", "Home"]) {
      media.dispatchEvent(Object.assign(new f.document.defaultView!.Event("keydown", { bubbles: true, cancelable: true }), { key }));
    }
    expect(f.anchor.isPinned()).toBe(true);
    // The same key left to the browser scrolls the transcript up.
    f.event("keydown", { key: "ArrowUp" });
    expect(f.anchor.isPinned()).toBe(false);
  });
  test("a key or drag some other control consumed still pauses following: only inline zoom's own consumption is no reading intent", () => {
    const f = fixture();
    const control = f.document.createElement("span");
    f.element.append(control);
    // An unrelated control (a custom list, say) that prevents the default.
    control.addEventListener("keydown", event => event.preventDefault());
    control.addEventListener("touchmove", event => event.preventDefault());
    f.owner.latest();
    control.dispatchEvent(Object.assign(new f.document.defaultView!.Event("keydown", { bubbles: true, cancelable: true }), { key: "ArrowUp" }));
    expect(f.anchor.isPinned()).toBe(false);
    f.owner.latest();
    const touch = (name: string, clientY: number) => {
      const event = Object.assign(new f.document.defaultView!.Event(name, { bubbles: true, cancelable: true }), { touches: [{ clientY }] });
      control.dispatchEvent(event as unknown as Event);
    };
    touch("touchstart", 100);
    touch("touchmove", 140);
    expect(f.anchor.isPinned()).toBe(false);
  });
  test("a touch gesture inside a text control does not move the conversation", () => {
    const f = fixture();
    const input = f.document.createElement("input");
    f.element.append(input);
    f.owner.latest();
    expect(f.anchor.isPinned()).toBe(true);
    f.eventAt(input as unknown as { dispatchEvent(event: Event): boolean }, "touchstart", { touches: [{ clientY: 100 }] });
    f.eventAt(input as unknown as { dispatchEvent(event: Event): boolean }, "touchmove", { touches: [{ clientY: 140 }] });
    expect(f.anchor.isPinned()).toBe(true);
    expect(f.frames.size).toBe(1);
    f.event("touchstart", { touches: [{ clientY: 100 }] });
    f.event("touchmove", { touches: [{ clientY: 140 }] });
    expect(f.anchor.isPinned()).toBe(false);
    expect(f.frames.size).toBe(0);
  });
  test("delayed and repeated programmatic echoes retain a paused near-end anchor", () => {
    const f = fixture();
    f.anchor.restore({ itemId: "line", offset: -280 });
    f.owner.request(); f.flush();
    f.event("scroll"); f.event("scroll");
    expect(f.anchor.isPinned()).toBe(false);
    f.grow(700); f.owner.request(true); f.flush();
    expect(f.element.scrollTop).toBe(280);
  });
  test("a shrink that clamps a following reader short of the new bottom keeps following", () => withBottomPadding(16, () => {
    const f = fixture();
    f.grow(1300); f.owner.request(); f.flush(0);
    expect(f.element.scrollTop).toBe(1000);
    // A disclosure collapsing below the end takes 118px. WebKit can clamp the
    // unreachable 1000 to 866, 16px (the scroller's bottom padding) short of
    // the new bottom 882, with no reader input at all.
    f.grow(1182); f.move(866); f.event("scroll");
    expect(f.anchor.isPinned()).toBe(true);
    f.flush(16);
    expect(f.element.scrollTop).toBe(882);
  }));
  // The steady state while a reply streams: scroll events at an unchanged
  // bottom. They are on the path the @perf follow budgets measure.
  test("scroll events at an unchanged bottom read no computed style", () => withBottomPadding(16, reads => {
    const f = fixture();
    f.grow(1300); f.owner.request(); f.flush(0);
    expect(f.element.scrollTop).toBe(1000);
    reads.count = 0;
    for (let i = 0; i < 5; i++) f.event("scroll");
    expect({ reads: reads.count, following: f.anchor.isPinned() }).toEqual({ reads: 0, following: true });
  }));
  test("a short clamp whose shrink is undone before the scroll event keeps following", () => withBottomPadding(16, () => {
    const f = fixture();
    f.grow(1300); f.owner.request(); f.flush(0);
    expect(f.element.scrollTop).toBe(1000);
    // WebKit can clamp the bottom 1000 against a layout that briefly lacks the
    // trailing 16px and restore the extent before the scroll event: the
    // reader lands at 984 with an unchanged extent and no input at all.
    f.move(984); f.event("scroll");
    expect(f.anchor.isPinned()).toBe(true);
    f.flush(16);
    expect(f.element.scrollTop).toBe(1000);
  }));
  for (const order of ["before", "after"] as const) test(`a Shift+Tab reveal landing where that clamp would is not a clamp, with focusin ${order} native placement`, () => withBottomPadding(16, () => {
    const f = fixture();
    stubRect(f.element, () => ({ top: 0, bottom: 300 }));
    const button = f.document.createElement("button");
    const next = f.document.createElement("button");
    f.element.append(button, next);
    let active: Element = next;
    Object.defineProperty(f.document, "activeElement", { configurable: true, get: () => active });
    stubRect(button, () => ({ top: 984 - f.element.scrollTop, bottom: 1014 - f.element.scrollTop }));
    f.grow(1300); f.owner.request(); f.flush(0);
    // The bottom 1000 clips the control's top; the browser reveals it at 984.
    f.eventAt(next, "keydown", { key: "Tab", shiftKey: true });
    active = button;
    if (order === "before") f.eventAt(button, "focusin");
    f.move(984);
    if (order === "after") f.eventAt(button, "focusin");
    f.event("scroll");
    for (const time of [16, 32, 64]) f.flush(time);
    expect({ top: button.getBoundingClientRect().top, following: f.anchor.isPinned() }).toEqual({ top: 0, following: false });
  }));
  // Other unexplained upward movement from the bottom is still the reader's.
  for (const landing of [990, 900]) test(`an unchanged extent's move from the bottom to ${landing} still pauses following`, () => withBottomPadding(16, () => {
    const f = fixture();
    f.grow(1300); f.owner.request(); f.flush(0);
    f.move(landing); f.event("scroll");
    f.flush(16);
    expect({ top: f.element.scrollTop, following: f.anchor.isPinned() }).toEqual({ top: landing, following: false });
  }));
  // Far above the new bottom 882, and just above it: inside the band where
  // WebKit's short clamp lands (the 16px bottom padding).
  for (const reveal of [300, 870]) for (const origin of ["Shift+Tab", "accessibility"] as const) for (const order of ["before", "after"] as const) test(`a ${origin} focus reveal to ${reveal} during a shrink is not a clamp, with focusin ${order} native placement`, () => withBottomPadding(16, () => {
    const f = fixture();
    stubRect(f.element, () => ({ top: 0, bottom: 300 }));
    const button = f.document.createElement("button");
    const next = f.document.createElement("button");
    f.element.append(button, next);
    let active: Element = next;
    Object.defineProperty(f.document, "activeElement", { configurable: true, get: () => active });
    stubRect(button, () => ({ top: reveal - f.element.scrollTop, bottom: reveal + 30 - f.element.scrollTop }));
    f.grow(1300); f.owner.request(); f.flush(0);
    expect(f.element.scrollTop).toBe(1000);
    // The transcript shrinks below the end while focus moves back to a
    // control above the new bottom 882; the browser reveals it at its top.
    if (origin === "Shift+Tab") f.eventAt(next, "keydown", { key: "Tab", shiftKey: true });
    active = button;
    f.grow(1182);
    if (order === "before") f.eventAt(button, "focusin");
    f.move(reveal);
    if (order === "after") f.eventAt(button, "focusin");
    f.event("scroll");
    for (const time of [16, 32, 64]) f.flush(time);
    expect({ top: button.getBoundingClientRect().top, following: f.anchor.isPinned() }).toEqual({ top: 0, following: false });
  }));
  for (const order of ["before", "after"] as const) test(`a short clamp is still a clamp when focus moves to a control the new bottom shows, with focusin ${order} it`, () => withBottomPadding(16, () => {
    const f = fixture();
    stubRect(f.element, () => ({ top: 0, bottom: 300 }));
    const button = f.document.createElement("button");
    f.element.append(button);
    Object.defineProperty(f.document, "activeElement", { configurable: true, get: () => button });
    stubRect(button, () => ({ top: 1000 - f.element.scrollTop, bottom: 1030 - f.element.scrollTop }));
    f.grow(1300); f.owner.request(); f.flush(0);
    // Focus explains no landing: the control is in view at 882 and at 866.
    f.grow(1182);
    if (order === "before") f.eventAt(button, "focusin");
    f.move(866);
    if (order === "after") f.eventAt(button, "focusin");
    f.event("scroll");
    for (const time of [16, 32, 64]) f.flush(time);
    expect({ top: f.element.scrollTop, following: f.anchor.isPinned() }).toEqual({ top: 882, following: true });
  }));
  test("clamping a paused reader to bottom does not resume on delayed echoes or regrowth", () => {
    const f = fixture();
    f.owner.pause(); f.move(296); f.event("scroll");
    f.grow(400); f.event("scroll"); f.owner.request(); f.flush(); f.event("scroll");
    expect(f.anchor.isPinned()).toBe(false);
    f.grow(800); f.owner.beforeMutation(); f.owner.request(true); f.flush();
    expect(f.anchor.isPinned()).toBe(false);
    expect(f.element.scrollTop).toBeLessThan(500);
  });
  test("multiple prepends retain the original semantic offset until correction", () => {
    const f = fixture();
    f.owner.pause(); f.move(100); f.event("scroll");
    f.owner.beforeMutation(); f.shift(100); f.grow(700); f.owner.request();
    f.owner.beforeMutation(); f.shift(200); f.grow(800); f.owner.request(); f.flush();
    expect(f.element.scrollTop).toBe(300);
    expect(f.writes).toEqual([300]);
  });
  test("latest moves immediately in one frame and follows further appends", () => {
    const f = fixture();
    f.owner.pause(); f.move(100); f.event("scroll"); f.owner.latest(); f.grow(800); f.flush();
    expect(f.element.scrollTop).toBe(500);
    expect(f.anchor.isPinned()).toBe(true);
    f.grow(900); f.owner.request(true); f.flush();
    expect(f.writes).toEqual([500, 600]);
  });
  test("hidden, cancelled, and disposed owners do not write stale work", () => {
    const f = fixture();
    f.owner.request(); f.grow(700); f.owner.cancel(); f.flush();
    expect(f.writes).toEqual([]);
    f.owner.request(); f.hide(); f.flush();
    expect(f.writes).toEqual([]);
    f.owner.dispose(); f.owner.latest(); f.flush();
    expect(f.writes).toEqual([]);
  });
  test("one owner per element; disposal releases ownership", () => {
    const f = fixture();
    expect(() => new CoordinatedScrollOwner(f.element, f.options)).toThrow("already has");
    f.owner.dispose();
    const replacement = new CoordinatedScrollOwner(f.element, f.options);
    replacement.dispose();
  });
  test("nested owner input pauses only the scroller receiving it", () => {
    const parent = fixture();
    const child = fixture();
    parent.element.append(child.element);
    parent.owner.latest(); child.owner.latest();
    child.event("wheel", { deltaY: -4 });
    expect(child.anchor.isPinned()).toBe(false);
    expect(parent.anchor.isPinned()).toBe(true);
    expect(child.frames.size).toBe(0);
    expect(parent.frames.size).toBe(1);
  });
  test("render and resize callbacks sharing a frame cannot spend two corrections", () => {
    const f = fixture();
    f.grow(700); f.owner.request(); f.owner.flush(100);
    f.grow(800); f.owner.request(); f.owner.flush(100);
    expect(f.writes).toEqual([400]);
    expect(f.frames.size).toBe(1);
    f.owner.flush(116);
    expect(f.writes).toEqual([400, 500]);
  });
  test("revealing a focused control is one write, and the anchor then holds it", () => {
    const f = fixture();
    // linkedom lays nothing out, so the two rectangles this reveal reasons
    // about are stubbed: a 300px client box at the top of the page, and a
    // field sitting 60px below its bottom edge.
    stubRect(f.element, () => ({ top: 0, bottom: 300 }));
    const field = f.document.createElement("input");
    f.element.append(field);
    let fieldTop = 340;
    stubRect(field, () => ({ top: fieldTop, bottom: fieldTop + 20 }));
    // A reader parked mid-transcript: the anchor's own correction is a no-op,
    // so any write in this frame is the reveal's.
    f.grow(900); f.move(300); f.owner.pause();

    f.owner.reveal(field as unknown as HTMLElement);
    expect(f.frames.size).toBe(1);
    f.flush();
    expect(f.writes).toEqual([360]);

    // The reveal re-captured through the anchor, so the next correction holds
    // the revealed position instead of snapping back to where it was.
    f.owner.request(); f.flush();
    expect(f.writes).toEqual([360]);
    expect(f.element.scrollTop).toBe(360);
    expect(f.anchor.isPinned()).toBe(false);

    // Already inside the box: nothing to reveal, nothing written.
    fieldTop = 100;
    f.owner.reveal(field as unknown as HTMLElement);
    f.flush();
    expect(f.writes).toEqual([360]);
  });
  test("a reveal clears the software keyboard, not just the scroller's own box", () => {
    const f = fixture();
    // The same 300px client box as above, with the field 30px above its
    // bottom edge — inside the box, so the box alone asks for no move. The
    // keyboard covers everything below 200: that is where the field really is.
    stubRect(f.element, () => ({ top: 0, bottom: 300 }));
    const field = f.document.createElement("input");
    f.element.append(field);
    stubRect(field, () => ({ top: 250, bottom: 270 }));
    f.grow(900); f.move(300); f.owner.pause();

    f.owner.reveal(field as unknown as HTMLElement);
    f.flush();
    expect(f.writes).toEqual([]);

    withVisibleBand({ height: 200, offsetTop: 0 }, () => {
      f.owner.reveal(field as unknown as HTMLElement);
      f.flush();
    });
    expect(f.writes).toEqual([370]);
  });
  test("on a page zoomed to 2x a reveal clears the keyboard in the part of the page that shows", () => {
    const f = fixture();
    // The same field. The screen is 400 px of page with zoom taken out, and
    // the reader sees 200 of them: the top half, with the keyboard below.
    stubRect(f.element, () => ({ top: 0, bottom: 300 }));
    const field = f.document.createElement("input");
    f.element.append(field);
    stubRect(field, () => ({ top: 250, bottom: 270 }));
    f.grow(900); f.move(300); f.owner.pause();

    withVisibleBand({ height: 200, offsetTop: 0, width: 200, scale: 2 }, () => {
      f.owner.reveal(field as unknown as HTMLElement);
      f.flush();
    }, { innerWidth: 400, innerHeight: 400 });
    expect(f.writes).toEqual([370]);

    // Panned 60 px down the page, the band is 60 to 260: the field ends 10 px under it.
    withVisibleBand({ height: 200, offsetTop: 60, width: 200, scale: 2 }, () => {
      f.owner.reveal(field as unknown as HTMLElement);
      f.flush();
    }, { innerWidth: 400, innerHeight: 400 });
    expect(f.writes).toEqual([370, 380]);
  });
  test("an end-aligned reveal puts the field and its answer controls at the bottom of the band", () => {
    const f = fixture();
    // The 300px client box again, with the keyboard covering everything below
    // 200. The field is already inside that band — high in it, where WebKit's
    // own focus scroll tends to leave it — so the minimal move has nothing to
    // do and the strip below the answer controls stays empty.
    stubRect(f.element, () => ({ top: 0, bottom: 300 }));
    const field = f.document.createElement("input");
    const actions = f.document.createElement("div");
    f.element.append(field, actions);
    stubRect(field, () => ({ top: 50, bottom: 70 }));
    stubRect(actions, () => ({ top: 80, bottom: 110 }));
    f.grow(900); f.move(300); f.owner.pause();

    withVisibleBand({ height: 200, offsetTop: 0 }, () => {
      f.owner.reveal(field as unknown as HTMLElement, { extent: actions as unknown as HTMLElement });
      f.flush();
      expect(f.writes).toEqual([]);

      // Held: field and answer controls are placed as one block, with the
      // block's bottom on the band's bottom, so the conversation fills
      // everything above it and nothing is left under the buttons.
      f.owner.hold(field as unknown as HTMLElement, { extent: actions as unknown as HTMLElement });
      f.flush();
      expect(f.writes).toEqual([210]);

      // Clamped by the scroller's own range: with only 40px of conversation
      // above it the scroller stops where it runs out rather than overscrolling.
      f.move(40); f.owner.pause();
      f.owner.hold(field as unknown as HTMLElement, { extent: actions as unknown as HTMLElement });
      f.flush();
      expect(f.writes).toEqual([210, 0]);
    });
  });
  test("an extent taller than the band aligns to its top instead", () => {
    const f = fixture();
    // A question whose field and answer controls together outrun the band:
    // putting the buttons on the band's bottom would scroll the question
    // itself out of view, so the block's top is what is aligned.
    stubRect(f.element, () => ({ top: 0, bottom: 300 }));
    const field = f.document.createElement("input");
    const actions = f.document.createElement("div");
    f.element.append(field, actions);
    stubRect(field, () => ({ top: 50, bottom: 70 }));
    stubRect(actions, () => ({ top: 80, bottom: 400 }));
    f.grow(900); f.move(300); f.owner.pause();

    withVisibleBand({ height: 200, offsetTop: 0 }, () => {
      f.owner.hold(field as unknown as HTMLElement, { extent: actions as unknown as HTMLElement });
      f.flush();
    });
    expect(f.writes).toEqual([350]);
  });
  test("a held control is put back after a scroll the owner did not write", () => {
    const f = fixture();
    // As in the reveal case above: a 300px client box at the top of the page.
    // This field's rectangle moves with the scroller, as a laid-out element
    // does — which is what makes the re-reveal after a foreign scroll a real
    // measurement rather than a replay of the first one.
    stubRect(f.element, () => ({ top: 0, bottom: 300 }));
    const field = f.document.createElement("input");
    f.element.append(field);
    stubRect(field, () => ({ top: 640 - f.element.scrollTop, bottom: 660 - f.element.scrollTop }));
    f.grow(900); f.move(300); f.owner.pause();

    f.owner.hold(field as unknown as HTMLElement);
    f.flush();
    expect(f.writes).toEqual([360]);
    // The echo of our own write: the held position is the one we are at, so
    // there is nothing to undo and no frame to spend.
    f.event("scroll");
    expect(f.frames.size).toBe(0);
    expect(f.writes).toEqual([360]);

    // WebKit autoscrolling the transcript while the caret is dragged: one
    // frame, one write, and the field is inside the box again.
    f.move(60);
    f.event("scroll");
    expect(f.frames.size).toBe(1);
    expect(f.anchor.isPinned()).toBe(false);
    f.flush();
    expect(f.writes).toEqual([360, 360]);
    expect(f.element.scrollTop).toBe(360);
    f.event("scroll");
    expect(f.frames.size).toBe(0);
    expect(f.writes).toEqual([360, 360]);

    // Released on blur: the scroller is left where it stands, and a foreign
    // scroll is the reader's again.
    f.owner.release();
    expect(f.element.scrollTop).toBe(360);
    f.move(60);
    f.event("scroll");
    expect(f.frames.size).toBe(0);
    expect(f.element.scrollTop).toBe(60);
    expect(f.writes).toEqual([360, 360]);
  });
  test("upward input with concurrent layout growth captures the actual reader position", () => {
    const f = fixture();
    f.event("wheel", { deltaY: -4 }); f.grow(700); f.move(296); f.event("scroll");
    f.owner.request(true); f.flush();
    expect(f.element.scrollTop).toBe(296);
    expect(f.anchor.isPinned()).toBe(false);
    f.move(390); f.event("scroll");
    expect(f.anchor.isPinned()).toBe(true);
    f.move(400); f.event("scroll");
    expect(f.anchor.isPinned()).toBe(true);
    f.flush(); expect(f.element.scrollTop).toBe(400);
  });
  test("revealBy pauses following and stops active smooth catch-up on downward and in-view reveals", () => {
    const f = fixture(() => "smooth");
    expect(coordinatedScrollOwner(f.element)).toBe(f.owner);
    f.owner.request(); f.flush(0);
    expect(f.element.scrollTop).toBe(300);
    // Start smooth catch-up toward 1300 (extent 1600, viewport 300).
    f.grow(1600);
    f.owner.request(true);
    f.flush(16);
    f.flush(64);
    const midCatchup = f.element.scrollTop;
    expect(midCatchup).toBeGreaterThan(300);
    expect(midCatchup).toBeLessThan(1300);
    expect(f.frames.size).toBe(1);

    // Downward Find reveal during active catch-up moves to the match, pauses
    // following, cancels catch-up, and ignores its own async scroll echo.
    f.owner.revealBy(200);
    const landed = f.element.scrollTop;
    expect(landed).toBeCloseTo(midCatchup + 200, 5);
    expect(f.anchor.isPinned()).toBe(false);
    expect(f.frames.size).toBe(0);
    f.event("scroll");
    expect(f.anchor.isPinned()).toBe(false);
    expect(f.frames.size).toBe(0);

    // Later streamed growth must keep the revealed position instead of catching up.
    f.grow(2000);
    f.owner.request(true);
    f.flush(120);
    expect(f.anchor.isPinned()).toBe(false);
    expect(f.element.scrollTop).toBeCloseTo(landed, 5);

    // Resume smooth catch-up, then land an already-in-view Find reveal (delta 0):
    // catch-up must still stop so the visible match is not scrolled away.
    f.owner.latest();
    f.flush(200);
    f.flush(240);
    const secondMid = f.element.scrollTop;
    expect(secondMid).toBeLessThan(1700);
    expect(f.frames.size).toBe(1);
    f.owner.revealBy(0);
    expect(f.anchor.isPinned()).toBe(false);
    expect(f.frames.size).toBe(0);
    expect(f.element.scrollTop).toBe(secondMid);
    f.flush(400);
    expect(f.element.scrollTop).toBe(secondMid);
  });
  test("revealBy landing inside the near-bottom band stays paused until deliberate downward scroll", () => {
    const f = fixture(() => "smooth", 48);
    f.owner.request(); f.flush(0);
    f.grow(1000);
    f.owner.request(true);
    f.flush(16);
    // Jump downward to 680 (within 48px of bottom 700).
    f.owner.revealBy(680 - f.element.scrollTop);
    expect(f.element.scrollTop).toBe(680);
    expect(f.anchor.isPinned()).toBe(false);
    // Async scroll echo for our own reveal must NOT resume following.
    f.event("scroll");
    expect(f.anchor.isPinned()).toBe(false);
    // A subsequent deliberate manual downward scroll to bottom DOES resume
    // (confirming upwardPending was not left set).
    f.move(695);
    f.event("scroll");
    expect(f.anchor.isPinned()).toBe(true);
  });
  test("a resized box shows a following reader the end at once, and new content still eases", () => {
    const f = fixture(() => "smooth");
    f.owner.request(); f.flush(0);
    f.resize(120);
    f.owner.request(); f.flush(16);
    expect(f.element.scrollTop).toBe(480);
    f.grow(900);
    f.owner.request(); f.flush(32);
    expect(f.element.scrollTop).toBeLessThan(780);
  });
  test("revealBy(0) preserves following when idle at the bottom with no catch-up, including fractional DPR", () => {
    const f = fixture(() => "smooth");
    f.owner.request(); f.flush(0);
    expect(f.element.scrollTop).toBe(300);
    expect(f.anchor.isPinned()).toBe(true);
    expect(f.owner.revealBy(0)).toBe(true);
    expect(f.anchor.isPinned()).toBe(true);
    expect(f.element.scrollTop).toBe(300);

    // Browser zoom or fractional DPR can leave settled scrollTop slightly under integer limit.
    f.grow(1000);
    f.move(699.1);
    expect(f.owner.revealBy(0)).toBe(true);
    expect(f.anchor.isPinned()).toBe(true);
    expect(f.element.scrollTop).toBe(699.1);
  });
  test("revealBy skips writing during elastic overscroll when clamping opposes delta, but moves toward the match", () => {
    const f = fixture(() => "smooth");
    f.owner.request(); f.flush(0);
    f.grow(1000); // limit = 700
    f.move(710);
    f.writes.length = 0;

    // Overscrolled past bottom, match slightly below: clamping to 700 would move upward.
    expect(f.owner.revealBy(2)).toBe(true);
    expect(f.writes).toEqual([]);
    expect(f.element.scrollTop).toBe(710);
    expect(f.anchor.isPinned()).toBe(true);

    // Overscrolled above top, match further above: clamping to 0 would move downward.
    f.move(-10);
    f.owner.pause();
    f.writes.length = 0;
    expect(f.owner.revealBy(-2)).toBe(true);
    expect(f.writes).toEqual([]);
    expect(f.element.scrollTop).toBe(-10);

    // Overscrolled past bottom, match genuinely above: moves toward the match and pauses.
    f.owner.latest(); f.flush(20);
    f.move(710);
    f.writes.length = 0;
    expect(f.owner.revealBy(-20)).toBe(true);
    expect(f.writes).toEqual([690]);
    expect(f.element.scrollTop).toBe(690);
    expect(f.anchor.isPinned()).toBe(false);
  });
  test("revealBy returns false without mutating when the owner is inactive", () => {
    const f = fixture(() => "smooth");
    f.owner.request(); f.flush(0);
    f.hide();
    f.writes.length = 0;
    expect(f.owner.revealBy(-100)).toBe(false);
    expect(f.writes).toEqual([]);
    expect(f.anchor.isPinned()).toBe(true);
  });
});
