import { attachCopyButtons } from "../preview/code-block";
import { appUrl } from "../shared/app-url";
import { attachInlineZoom, FRAME_CLASS, inlineZoomOf, removeInlineFrame } from "../zoom/inline";
import { coordinatedScrollOwner } from "./coordinated-scroll";
import { copyChatText } from "./copy-actions";
import { chatMediaKind, openChatMedia } from "./media-viewer";

/** Reconcile only one native assistant bubble. Return its logical focused
 * control for restoration after the staging tree is installed, never autofocus.
 */
export function reconcileChatVisuals(content: HTMLElement, next: HTMLElement): HTMLElement | null {
  const selector = ".chat-visual[data-visual-occurrence]";
  const retained = new Map(Array.from(content.querySelectorAll<HTMLElement>(selector), visual => [visual.dataset.visualOccurrence!, visual]));
  // Every visual the re-render does not reuse is discarded with the old
  // content: its zoom is let go (see releaseChatVisuals).
  const reused = new Set<HTMLElement>();
  const active = content.ownerDocument.activeElement as HTMLElement | null;
  let focus: HTMLElement | null = null;
  for (const visual of next.querySelectorAll<HTMLElement>(selector)) {
    const previous = retained.get(visual.dataset.visualOccurrence!);
    if (!previous) continue;
    const sameSnapshot = previous.dataset.visualKey !== undefined && previous.dataset.visualKey === visual.dataset.visualKey;
    // Reused only in the same mode: an image moved into or out of a
    // <summary> (plain there, framed elsewhere) is rendered anew.
    const sameMode = previous.hasAttribute("data-visual-plain") === visual.hasAttribute("data-visual-plain");
    if (sameSnapshot && sameMode && previous.dataset.visualState !== "pending" && previous.dataset.visualState === visual.dataset.visualState) {
      // Captured bytes are immutable. Preserve the image, loaded source,
      // decode-failure fallback and controls without requesting them again.
      previous.dataset.visualIndex = visual.dataset.visualIndex;
      visual.replaceWith(previous);
      reused.add(previous);
      if (active && previous.contains(active)) focus = active;
      continue;
    }
    // Pending/refused source is live text, not immutable captured bytes. Keep
    // the new source/status/copy handlers, transferring only the reader's view.
    if (previous.querySelector('[data-visual-tab="source"]')?.getAttribute("aria-pressed") === "true") {
      const preview = visual.querySelector<HTMLElement>(".chat-visual-preview");
      const source = visual.querySelector<HTMLElement>(".chat-visual-source");
      if (source) {
        source.hidden = false;
        if (preview) preview.hidden = true;
        for (const tab of visual.querySelectorAll<HTMLElement>("[data-visual-tab]")) tab.setAttribute("aria-pressed", String(tab.dataset.visualTab === "source"));
      }
    }
    const copy = visual.querySelector<HTMLButtonElement>("[data-visual-copy]");
    if (sameSnapshot && previous.dataset.visualSourceLoaded) {
      const code = visual.querySelector(".chat-visual-source code");
      if (code) {
        code.textContent = previous.querySelector(".chat-visual-source code")?.textContent ?? "";
        visual.dataset.visualSourceLoaded = "true";
        if (copy) { copy.disabled = false; copy.removeAttribute("title"); }
      }
    }
    if (!active || !previous.contains(active)) continue;
    const control = active.matches('[data-visual-tab="source"]') ? '[data-visual-tab="source"]'
      : active.matches('[data-visual-tab="preview"]') ? '[data-visual-tab="preview"]'
      : active.matches("[data-visual-copy]") ? "[data-visual-copy]" : null;
    if (control) focus = visual.querySelector<HTMLElement>(control);
    if (focus === copy && copy?.disabled) {
      // Capture may issue an id while Copy is focused. Keep this same logical
      // control focusable, but unavailable until the immutable source loads.
      // The click path still requires visualSourceLoaded before copying.
      copy.disabled = false;
      copy.setAttribute("aria-disabled", "true");
    }
  }
  for (const visual of retained.values()) if (!reused.has(visual)) releaseChatVisuals(visual);
  return focus;
}

/** Bind only new visual nodes. Retained previews keep source state while text streams. */
export function decorateChatVisuals(root: HTMLElement): void {
  // These surfaces have no snapshot capture. Their SVG stays ordinary code,
  // with the same copy decoration as other readable source blocks.
  const uncaptured = "#chat-aside-answer, .chat-request-plan, .chat-subagent-result";
  if (root.matches(uncaptured)) attachCopyButtons(root);
  for (const content of root.querySelectorAll<HTMLElement>(uncaptured)) attachCopyButtons(content);
  for (const visual of root.querySelectorAll<HTMLElement>(".chat-visual")) {
    if (visual.dataset.visualBound) continue;
    visual.dataset.visualBound = "true";
    const status = visual.querySelector<HTMLElement>(".chat-visual-status");
    const copyButton = visual.querySelector<HTMLButtonElement>("[data-visual-copy]");
    let loading: Promise<string> | undefined;
    const source = (): Promise<string> => {
      const code = visual.querySelector<HTMLElement>(".chat-visual-source code");
      if (!code) return Promise.reject(new Error("SVG source is unavailable."));
      if (visual.dataset.visualSourceLoaded) return Promise.resolve(code.textContent ?? "");
      loading ??= (async () => {
        const url = visual.dataset.visualSourceUrl;
        const id = url?.match(/\/api\/chat\/visuals\/([0-9a-f]{64})\/source$/)?.[1];
        if (!id || url !== appUrl(`/api/chat/visuals/${id}/source`)) throw new Error("SVG source is unavailable.");
        const response = await fetch(url);
        if (!response.ok) throw new Error("Could not load SVG source.");
        // Response.text() consumes a leading UTF-8 BOM. Source and Copy must
        // retain that character from the immutable captured bytes.
        const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(await response.arrayBuffer());
        code.textContent = text;
        visual.dataset.visualSourceLoaded = "true";
        if (copyButton) {
          copyButton.disabled = false;
          copyButton.removeAttribute("title");
          copyButton.removeAttribute("aria-disabled");
        }
        return text;
      })().catch(error => { loading = undefined; throw error; });
      return loading;
    };
    visual.addEventListener("click", event => {
      const target = event.target as Element;
      const tab = target.closest<HTMLElement>("[data-visual-tab]");
      if (tab) {
        const showSource = tab.dataset.visualTab === "source";
        const preview = visual.querySelector<HTMLElement>(".chat-visual-preview");
        const sourcePanel = visual.querySelector<HTMLElement>(".chat-visual-source");
        if (preview) preview.hidden = showSource;
        if (sourcePanel) sourcePanel.hidden = !showSource;
        for (const button of visual.querySelectorAll<HTMLElement>("[data-visual-tab]")) {
          button.setAttribute("aria-pressed", String(button === tab));
        }
        if (showSource) void source().catch(error => { if (status) status.textContent = messageOf(error); });
        return;
      }
      const copy = target.closest<HTMLButtonElement>("[data-visual-copy]");
      // Source is loaded before copying is enabled. Start clipboard work in
      // this click's activation, never after awaiting a network response.
      if (copy && !copy.disabled && visual.dataset.visualSourceLoaded) {
        const text = visual.querySelector(".chat-visual-source code")?.textContent ?? "";
        void copyChatText(copy, text, message => { if (status) status.textContent = message; })
          .catch(error => { if (status) status.textContent = messageOf(error); });
      }
    });
    // A pending Source view can survive capture without another tab click.
    // Each new node owns its source cache and handlers; old responses cannot
    // populate the newly issued snapshot or freeze a later streaming prefix.
    if (visual.querySelector('[data-visual-tab="source"]')?.getAttribute("aria-pressed") === "true"
      || copyButton?.getAttribute("aria-disabled") === "true") {
      void source().catch(error => { if (status) status.textContent = messageOf(error); });
    }
    // A framed image, or a plain one (inside a disclosure's summary, which
    // offers no zoom).
    const image = visual.querySelector<HTMLImageElement>(".chat-visual-enlarge img, .chat-visual-plain");
    if (image) {
      if (image.closest(".chat-visual-enlarge")) bindVisualZoom(visual, image);
      const failed = () => {
        const fallback = visual.querySelector<HTMLElement>(".chat-visual-fallback");
        if (fallback) fallback.hidden = false;
        // The zoom toolbar, and its controller, go with their media.
        const frame = image.closest<HTMLElement>(`.${FRAME_CLASS}`);
        if (frame) removeInlineFrame(frame);
        else (image.closest(".chat-visual-enlarge") ?? image).remove();
      };
      image.addEventListener("error", failed, { once: true });
      // Cached failures can finish before this newly rendered node is bound.
      // An unrequested lazy image is not complete, so it remains a preview.
      if (image.complete && image.naturalWidth === 0) failed();
    }
  }
}

// Let go of the inline zoom of every visual in `root`, which chat is
// discarding (a re-render's unused visual, a removed entry, a cleared
// timeline). A controller otherwise lets go only at its next event, and the
// window and visual viewport listeners it holds would keep the discarded DOM
// alive until then.
export function releaseChatVisuals(root: ParentNode): void {
  for (const frame of Array.from(root.querySelectorAll<HTMLElement>(`.${FRAME_CLASS}`))) inlineZoomOf(frame)?.dispose();
}

// A zoomed visual's touch pan, handed on at its edge, scrolls the transcript
// for the reader. The transcript's coordinated scroll owner is its one
// position writer, active or not, so the scroll goes through it, as the
// reader's own movement (never as auto-follow); only a scroller with no
// owner scrolls itself.
export function scrollTranscriptForReader(scroller: HTMLElement, by: number): void {
  const owner = coordinatedScrollOwner(scroller);
  if (owner) owner.readerScrollBy(by);
  else scroller.scrollBy({ top: by, behavior: "instant" });
}

// Inline zoom for a visual, with the shared viewer behind its click at fit and
// its expand control. Zoom lives on the frame, and the frame lives on the
// retained visual: `reconcileChatVisuals` keeps a captured visual's node
// across streamed text, matched by its occurrence while its snapshot and
// state hold, so a text delta never resets the zoom.
function bindVisualZoom(visual: HTMLElement, image: HTMLImageElement): void {
  const frame = image.closest<HTMLElement>(`.${FRAME_CLASS}`);
  const button = image.closest<HTMLElement>(".chat-visual-enlarge");
  if (!frame || !button) return;
  // The capture's recorded type, not its extensionless serving URL, says
  // whether it is raster (see chatMediaKind).
  const kind = chatMediaKind(visual.dataset.visualType);
  attachInlineZoom(frame, {
    kind,
    open: (opener, viaKeyboard) => {
      const { width, height } = frame.getBoundingClientRect();
      openChatMedia({ source: image.getAttribute("src") ?? "", name: image.alt, kind, opener, viaKeyboard, fallbackSize: { width, height } });
    },
    scrollForReader: scrollTranscriptForReader,
  });
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : "SVG source is unavailable.";
}
