import { expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { createPreviewEngine, insideSkipped } from "./preview-engine";
import { DEFAULT_MATCH_OPTIONS } from "./matcher";
import type { FindOutcome } from "./engine";
import { markFindRedrawn, setFindStandIn } from "./stand-in";

test("revealing controls before unchanged output preserves the selected match", () => {
  const { document } = parseHTML('<html><body><article><button hidden>Latest output</button><pre>needle needle</pre></article><aside></aside></body></html>');
  document.createRange = () => {
    const range = {
      startContainer: null as unknown as Node, startOffset: 0,
      endContainer: null as unknown as Node, endOffset: 0,
      setStart(node: Node, offset: number) { range.startContainer = node; range.startOffset = offset; },
      setEnd(node: Node, offset: number) { range.endContainer = node; range.endOffset = offset; },
    };
    return range as unknown as Range;
  };
  const root = document.querySelector("article") as unknown as HTMLElement;
  const slot = document.querySelector("aside") as unknown as HTMLElement;
  const engine = createPreviewEngine(root, root, slot, { revealMatch: () => true });
  let outcome: FindOutcome | undefined;
  engine.setOnOutcome(value => { outcome = value; });
  engine.run("needle", DEFAULT_MATCH_OPTIONS, { reveal: false });
  engine.step(1, "needle", DEFAULT_MATCH_OPTIONS);
  expect(outcome).toMatchObject({ total: 2, index: 1 });
  document.querySelector("button")!.removeAttribute("hidden");
  engine.run("needle", DEFAULT_MATCH_OPTIONS, { reveal: false });
  expect(outcome).toMatchObject({ total: 2, index: 1 });
});

test("dynamic targets reset match position and own bar, focus, and range reveal", () => {
  const { document } = parseHTML('<html><body><article>needle needle</article><section>needle</section><aside></aside><nav></nav></body></html>');
  const roots = Array.from(document.body.children) as unknown as HTMLElement[];
  const [first, second, firstSlot, secondSlot] = roots as [HTMLElement, HTMLElement, HTMLElement, HTMLElement];
  let target = first;
  let slot = firstSlot;
  let focused: HTMLElement | undefined;
  let revealed = 0;
  let outcome: FindOutcome | undefined;
  first.focus = () => { focused = first; };
  second.focus = () => { focused = second; };
  // Linkedom does not implement text offsets on its Range. Geometry must never
  // be read here: the supplied reveal handler owns that operation completely.
  document.createRange = () => ({ setStart() {}, setEnd() {} }) as unknown as Range;
  const engine = createPreviewEngine(first, first, firstSlot, {
    target: () => target,
    barHost: () => slot,
    focusTarget: () => target,
    revealMatch: () => { revealed++; return true; },
  });
  engine.setOnOutcome(value => { outcome = value; });
  engine.run("needle", DEFAULT_MATCH_OPTIONS, { reveal: true });
  engine.step(1, "needle", DEFAULT_MATCH_OPTIONS);
  expect(outcome).toMatchObject({ total: 2, index: 1 });
  expect(engine.barHost()).toBe(firstSlot);
  target = second; slot = secondSlot;
  engine.run("needle", DEFAULT_MATCH_OPTIONS, { reveal: true });
  expect(outcome).toMatchObject({ total: 1, index: 0 });
  expect(engine.barHost()).toBe(secondSlot);
  engine.focusSurface();
  expect(focused).toBe(second);
  expect(revealed).toBe(4);
});

test("a mutation inside skipped chrome is recognised as not changing the matches", () => {
  const { document } = parseHTML('<html><body><div data-find-skip><time>Today</time></div><p>Today</p></body></html>');
  const time = document.querySelector("time")!;
  expect(insideSkipped(time as unknown as Node)).toBe(true);
  expect(insideSkipped(time.firstChild as unknown as Node)).toBe(true);
  expect(insideSkipped(document.querySelector("p")!.firstChild as unknown as Node)).toBe(false);
});

test("matches in a stand-in count in order; moving to one asks it to render, and the rendered match stays current", () => {
  const { document } = parseHTML('<html><body><article><p>needle</p><div id="diff"></div><p>needle</p></article><aside></aside></body></html>');
  document.createRange = () => ({ setStart() {}, setEnd() {} }) as unknown as Range;
  const root = document.querySelector("article") as unknown as HTMLElement;
  const slot = document.querySelector("aside") as unknown as HTMLElement;
  const diff = document.querySelector("#diff") as unknown as HTMLElement;
  let located: (() => Range | null) | null = null;
  let cancelled = 0;
  setFindStandIn(diff, {
    text: () => "a needle\nneedle\n",
    reveal: locate => { located = locate; return () => { cancelled += 1; }; },
  });
  let revealed = 0;
  const engine = createPreviewEngine(root, root, slot, { revealMatch: () => { revealed += 1; return true; } });
  let outcome: FindOutcome | undefined;
  engine.setOnOutcome(value => { outcome = value; });
  engine.run("needle", DEFAULT_MATCH_OPTIONS, { reveal: true });
  // The rendered first match, the stand-in's two, the rendered last one.
  expect(outcome).toMatchObject({ total: 4, index: 0 });
  expect(revealed).toBe(1);

  engine.step(1, "needle", DEFAULT_MATCH_OPTIONS);
  expect(outcome).toMatchObject({ total: 4, index: 1 });
  expect(revealed).toBe(1);
  expect(located).not.toBeNull();
  expect(located!()).toBeNull();

  // The diff renders the same lines and drops its stand-in; the re-run that
  // follows finds the same match, now with a range for the reveal to hold.
  diff.innerHTML = "<div>a needle</div><div>needle</div>";
  setFindStandIn(diff, null);
  engine.run("needle", DEFAULT_MATCH_OPTIONS, { reveal: false });
  expect(outcome).toMatchObject({ total: 4, index: 1 });
  expect(located!()).not.toBeNull();
  expect(cancelled).toBe(0);

  // Moving on ends the reveal.
  engine.step(1, "needle", DEFAULT_MATCH_OPTIONS);
  expect(cancelled).toBe(1);
  expect(revealed).toBe(2);
});

test("a selected stand-in match stays selected when text before it changes, before and as it renders", () => {
  // A hint above the diff, longer than a line of it: folding it moves every
  // offset after it by more than the occurrences' spacing.
  const { document } = parseHTML('<html><body><article><p id="hint">Click a line number to comment on it, then finish your review.</p><div id="diff"></div></article><aside></aside></body></html>');
  document.createRange = () => ({ setStart() {}, setEnd() {} }) as unknown as Range;
  const root = document.querySelector("article") as unknown as HTMLElement;
  const slot = document.querySelector("aside") as unknown as HTMLElement;
  const diff = document.querySelector("#diff") as unknown as HTMLElement;
  const hint = document.querySelector("#hint") as unknown as HTMLElement;
  setFindStandIn(diff, { text: () => "needle 1\nneedle 2\nneedle 3\nneedle 4\nneedle 5\n", reveal: () => () => undefined });
  const engine = createPreviewEngine(root, root, slot, { revealMatch: () => true });
  let outcome: FindOutcome | undefined;
  engine.setOnOutcome(value => { outcome = value; });
  engine.run("needle", DEFAULT_MATCH_OPTIONS, { reveal: false });
  engine.step(1, "needle", DEFAULT_MATCH_OPTIONS);
  expect(outcome).toMatchObject({ total: 5, index: 1 });

  // The hint folds: still the second.
  hint.setAttribute("hidden", "");
  engine.run("needle", DEFAULT_MATCH_OPTIONS, { reveal: false });
  expect(outcome).toMatchObject({ total: 5, index: 1 });

  // It opens again as the diff renders the same lines: still the second.
  hint.removeAttribute("hidden");
  diff.innerHTML = "<div>needle 1</div><div>needle 2</div><div>needle 3</div><div>needle 4</div><div>needle 5</div>";
  setFindStandIn(diff, null);
  engine.run("needle", DEFAULT_MATCH_OPTIONS, { reveal: false });
  expect(outcome).toMatchObject({ total: 5, index: 1 });
});

test("a surface's redraw inside a shadow tree re-runs an open bar, and not once it has closed", async () => {
  const { document, Event: DomEvent } = parseHTML('<html><body><article><div class="host"></div></article><aside></aside></body></html>');
  const root = document.querySelector("article") as unknown as HTMLElement;
  const slot = document.querySelector("aside") as unknown as HTMLElement;
  const host = document.querySelector(".host")!;
  const engine = createPreviewEngine(root, root, slot, { revealMatch: () => true });
  // The unit suite has no MutationObserver: one that sees nothing, so only
  // the redraw can re-run the bar. Its events are linkedom's.
  const globals = globalThis as { MutationObserver?: unknown; Event: unknown };
  const native = { MutationObserver: globals.MutationObserver, Event: globals.Event };
  globals.MutationObserver = class { observe() {} disconnect() {} };
  globals.Event = DomEvent;
  try {
    let changes = 0;
    engine.watch!(() => { changes += 1; });
    markFindRedrawn(host as unknown as Element);
    await Promise.resolve();
    expect(changes).toBe(1);
    engine.unwatch!();
    markFindRedrawn(host as unknown as Element);
    await Promise.resolve();
    expect(changes).toBe(1);
  } finally {
    globals.MutationObserver = native.MutationObserver;
    globals.Event = native.Event;
  }
});
