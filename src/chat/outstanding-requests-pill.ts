// The outstanding-request pill: how many permissions and questions wait for
// an answer, and a way to the first one that can be given. It owns the pill,
// its count and the observer that hides it while its target is on screen; the
// coordinator owns the jump itself, which moves the timeline and focus.

import type { ChatContext } from "./chat-context";
import { activeInteractionRequests } from "./interaction-order";

export interface OutstandingRequestsContext extends Pick<ChatContext, "projection"> {
  /** The parent's scroller, and the transcript rendered inside it. */
  timeline: HTMLElement;
  items: HTMLElement;
  /** Whether a drill-down lies over the parent's timeline. */
  covered(): boolean;
  /** Takes the reader to the request's card in the parent's timeline. */
  jumpTo(itemId: string): void;
}

export interface OutstandingRequestsPill {
  /** The projection was painted. */
  sync(): void;
  /** A drill-down opened over the timeline, or left it. */
  syncVisibility(): void;
}

export function createOutstandingRequestsPill(context: OutstandingRequestsContext): OutstandingRequestsPill {
  const { timeline, items } = context;
  const requestsJump = document.querySelector<HTMLButtonElement>("#chat-requests-jump");

  /**
   * Outstanding requests, pinned so they cannot scroll away. Ten permissions in
   * one turn left a user unable to tell which still needed them; per-card
   * styling alone does not answer that in a long transcript, because you still
   * have to scroll and count. This says how many and takes you to one.
   */
  let paintedRequests = "";
  let outstandingCount = 0;
  // The pill leads to a request; while that request is already on screen it
  // has nothing to offer, and it is floating over the very card the user is
  // answering. Intersection is the right question to ask, and an observer
  // answers it off the scroll path — reading geometry per frame here would
  // both force a layout and flicker as the card crosses the edge.
  let requestObserver: IntersectionObserver | null = null;
  let observedRequestCard: Element | null = null;
  let requestTargetVisible = false;
  const syncRequestsJumpVisibility = () => {
    if (!requestsJump) return;
    // A parent card keeps intersecting the parent timeline while the
    // drill-down is pushed over it, but the reader cannot reach it there —
    // and the pill is layered above the pushed screen precisely so a request
    // the parent is waiting on stays visible from inside a subagent. So the
    // target does not count as on screen while the layer is up. A card
    // observed in the drill-down's own timeline is the layer's own business
    // and is unaffected.
    const buried = context.covered() && Boolean(observedRequestCard && items.contains(observedRequestCard));
    requestsJump.hidden = outstandingCount === 0 || (requestTargetVisible && !buried);
  };
  /**
   * One observer, on the card the pill currently points at. It is torn down
   * and rebuilt whenever that element changes — a new target, a re-rendered
   * card, another conversation, or no outstanding request at all — so nothing
   * is left observing a node the timeline has dropped.
   * The current observer shares the document lifetime of initChat. Do not
   * disconnect it on pagehide: iOS can retain the page (see the save handler).
   * If this surface gains a dispose path, release this observer there too.
   */
  const observeRequestTarget = (id: string | undefined) => {
    const card = id ? items.querySelector(`[data-chat-item-id="${CSS.escape(id)}"]`) : null;
    if (card === observedRequestCard) return;
    observedRequestCard = card;
    requestObserver?.disconnect();
    requestObserver = null;
    requestTargetVisible = false;
    if (!card || typeof IntersectionObserver !== "function") return;
    requestObserver = new IntersectionObserver(entries => {
      const entry = entries.at(-1);
      if (!entry) return;
      // Half the card, or half of what the timeline can show — a sliver of a
      // card crossing the edge leaves its answer field and its Answer/Reject
      // controls off screen, and the pill is the only way back to them. The
      // dense threshold list is what has the rule re-evaluated as the card
      // scrolls rather than only as it enters and leaves.
      requestTargetVisible = entry.isIntersecting
        && (entry.intersectionRatio >= 0.5
          || (entry.rootBounds ? entry.intersectionRect.height >= entry.rootBounds.height / 2 : false));
      syncRequestsJumpVisibility();
    }, { root: timeline, threshold: Array.from({ length: 21 }, (_, index) => index / 20) });
    requestObserver.observe(card);
  };
  const syncOutstandingRequests = () => {
    if (!requestsJump) return;
    const projection = context.projection();
    const outstanding = projection
      ? projection.items.filter(item => (item.type === "permission" || item.type === "question") && item.status === "pending")
      : [];
    const target = projection ? activeInteractionRequests(projection.items, projection.conversationId)[0] : undefined;
    // Skipped when nothing changed: rewriting the pill's text every frame
    // replaces the text node a finger may be resting on.
    const signature = `${outstanding.length}\u0001${target?.id ?? ""}`;
    if (signature !== paintedRequests) {
      paintedRequests = signature;
      if (outstanding.length === 0) {
        requestsJump.textContent = "";
        delete requestsJump.dataset.requestTarget;
      } else {
        const noun = outstanding.length === 1 ? "request needs" : "requests need";
        requestsJump.textContent = `${outstanding.length} ${noun} your answer`;
        // Jump only to an answerable head, never a request waiting behind it.
        requestsJump.dataset.requestTarget = target!.id;
      }
    }
    // The count is the text's business; whether the pill shows is the
    // observer's, so these run on every sync even when the text did not move.
    outstandingCount = outstanding.length;
    observeRequestTarget(target?.id);
    syncRequestsJumpVisibility();
  };

  requestsJump?.addEventListener("click", () => {
    const id = requestsJump.dataset.requestTarget;
    if (!id) return;
    context.jumpTo(id);
  });

  return { sync: syncOutstandingRequests, syncVisibility: syncRequestsJumpVisibility };
}
