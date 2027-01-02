// The prompt rail: one dot per recent prompt along the transcript's edge, to
// tap or scrub. It owns the rail, its floating label, the scrub gesture and
// the flash that marks where a jump landed; the coordinator calls `sync` after
// a paint and `syncActive` when the timeline moved.

import type { ChatContext } from "./chat-context";
import { measureChatWork } from "./performance";
import { promptSnippet } from "./prompt-snippet";
import { reducedMotion } from "./scroll-motion";
import type { ConversationItem } from "./types";

export interface PromptRailContext extends Pick<ChatContext, "projection"> {
  surface: HTMLElement;
  /** The parent's scroller, and the transcript rendered inside it. */
  timeline: HTMLElement;
  items: HTMLElement;
  /** Whether the coordinator hears the transcript's own growth. */
  resizeObserved(): boolean;
  /** A jump is the reader's own move: the timeline stops following. */
  pauseFollowing(): void;
}

export interface PromptRail {
  /** The projection was painted. */
  sync(): void;
  /** The timeline scrolled, so another prompt may govern it. */
  syncActive(): void;
  /** Scrolls the timeline to any of its items, and returns that item's element. */
  jumpTo(itemId: string, smooth: boolean): HTMLElement | null;
}

export function createPromptRail(context: PromptRailContext): PromptRail {
  const { surface, timeline, items } = context;
  const promptRail = document.querySelector<HTMLElement>("#chat-prompt-rail");

  /**
   * Where the transcript starts and ends, from the surface's top: the rail
   * lies over the transcript and the stylesheet keeps it between the two, so
   * a long rail on a short surface does not reach the header, the status
   * area or the composer.
   */
  const railArea = surface.querySelector<HTMLElement>(".chat-transcript-area");
  const syncPromptRailRoom = () => {
    if (!promptRail || !railArea) return;
    const area = railArea.getBoundingClientRect();
    // Not laid out, as on another tab: what was measured last still stands.
    if (area.height <= 0) return;
    const top = surface.getBoundingClientRect().top;
    promptRail.style.setProperty("--chat-rail-ceiling", `${Math.round(area.top - top)}px`);
    promptRail.style.setProperty("--chat-rail-floor", `${Math.round(area.bottom - top)}px`);
    // Two dots and the way to more need this much.
    promptRail.toggleAttribute("data-no-room", area.height < 96);
    showActiveDot();
  };
  // A rail too long for the transcript scrolls; the current dot stays in view,
  // except under the hand of someone moving along the rail.
  // A pointer that only rests where the rail appeared does not hold it.
  let railHeld = false;
  const syncRailCue = () => {
    if (!promptRail) return;
    promptRail.toggleAttribute("data-more-above", promptRail.scrollTop > 1);
    promptRail.toggleAttribute("data-more-below", promptRail.scrollTop + promptRail.clientHeight < promptRail.scrollHeight - 1);
  };
  const showDot = (dot: HTMLElement) => {
    if (!promptRail) return;
    const spare = (promptRail.clientHeight - dot.offsetHeight) / 2;
    promptRail.scrollTop = dot.offsetTop - spare;
  };
  const showActiveDot = () => {
    if (!promptRail || promptRail.hidden) return;
    const active = promptRail.querySelector<HTMLElement>(".is-active");
    if (active && !scrubbedDot && !railHeld && !promptRail.contains(document.activeElement) && promptRail.scrollHeight > promptRail.clientHeight) showDot(active);
    syncRailCue();
  };
  promptRail?.addEventListener("scroll", syncRailCue, { passive: true });
  promptRail?.addEventListener("pointerleave", () => { railHeld = false; showActiveDot(); });
  promptRail?.addEventListener("focusout", () => queueMicrotask(showActiveDot));
  if (railArea && typeof ResizeObserver === "function") new ResizeObserver(syncPromptRailRoom).observe(railArea);

  /**
   * One dot per user prompt, newest at the bottom — tap to jump back to that
   * exchange. Hidden below two prompts, where the rail carries no information,
   * and capped to the most recent dozen so it cannot outgrow the viewport.
   */
  let paintedRail = "";
  const syncPromptRail = () => {
    if (!promptRail) return;
    const projection = context.projection();
    const prompts = projection
      ? projection.items.filter((item): item is Extract<ConversationItem, { type: "user_message" }> => item.type === "user_message")
      : [];
    // Rebuilt only when the dots would differ; the active marking still runs
    // every call, since it follows the scroll position rather than the set.
    const signature = prompts.length < 2 ? "" : prompts.slice(-12).map(prompt => prompt.id).join("\u0002");
    if (signature === paintedRail) {
      // Content that grows under an unchanged set of dots resizes `items`:
      // the coordinator's resize observer marks the active dot then, from a settled layout.
      if (signature !== "" && !context.resizeObserved()) syncPromptRailActive();
      return;
    }
    paintedRail = signature;
    dropRailLabel();
    if (prompts.length < 2) {
      promptRail.hidden = true;
      promptRail.replaceChildren();
      return;
    }
    promptRail.replaceChildren(...prompts.slice(-12).map(prompt => {
      const dot = document.createElement("button");
      dot.type = "button";
      dot.className = "chat-prompt-dot";
      dot.dataset.promptTarget = prompt.id;
      const snippet = promptSnippet(prompt.text);
      dot.dataset.prompt = snippet;
      dot.setAttribute("aria-label", `Jump to: ${snippet}`);
      return dot;
    }));
    promptRail.hidden = false;
    // The stylesheet keeps the rail on the transcript, and needs its height for that.
    promptRail.style.setProperty("--chat-rail-dots", String(promptRail.childElementCount));
    syncPromptRailRoom();
    syncPromptRailActive();
  };

  /** Marks the dot of the prompt currently governing the viewport. */
  const syncPromptRailActive = () => {
    if (!promptRail || promptRail.hidden) return;
    const finish = measureChatWork("rail-geometry");
    const dots = [...promptRail.querySelectorAll<HTMLElement>("[data-prompt-target]")];
    let activeId: string | null = null;
    if (timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop <= 48) {
      // At the end of the timeline the newest exchange governs even when it
      // is too short to scroll to the top — without this, jumping to the
      // last prompt leaves the previous dot lit.
      activeId = dots.at(-1)?.dataset.promptTarget ?? null;
    } else {
      const bounds = timeline.getBoundingClientRect();
      for (const dot of dots) {
        const node = items.querySelector(`[data-chat-item-id="${CSS.escape(dot.dataset.promptTarget!)}"]`);
        if (node && node.getBoundingClientRect().top - bounds.top <= 60) activeId = dot.dataset.promptTarget!;
      }
    }
    const before = promptRail.querySelector(".is-active");
    for (const dot of dots) dot.classList.toggle("is-active", dot.dataset.promptTarget === activeId);
    if (!promptRail.contains(document.activeElement)) setRailStop(promptRail.querySelector<HTMLElement>(".is-active") ?? dots.at(-1));
    if (promptRail.querySelector(".is-active") !== before) showActiveDot();
    finish();
  };

  // One Tab stop for the whole rail, on the prompt being read; the arrow keys
  // move along it.
  const setRailStop = (stop: HTMLElement | undefined) => {
    for (const dot of promptRail?.querySelectorAll<HTMLElement>("[data-prompt-target]") ?? []) dot.tabIndex = dot === stop ? 0 : -1;
  };
  promptRail?.addEventListener("keydown", event => {
    if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
    const dots = [...promptRail.querySelectorAll<HTMLElement>("[data-prompt-target]")];
    const at = dots.indexOf(document.activeElement as HTMLElement);
    if (at < 0) return;
    const to = { ArrowUp: at - 1, ArrowDown: at + 1, Home: 0, End: dots.length - 1 }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    const next = dots[Math.max(0, Math.min(dots.length - 1, to))]!;
    setRailStop(next);
    showDot(next);
    next.focus({ preventScroll: true });
  });

  // The rail scrubs like an iOS scroll index: press anywhere on it to see
  // which prompt a dot is, slide to preview others (the timeline follows
  // live), release to land. A floating label carries the prompt text.
  const railLabel = document.createElement("div");
  railLabel.id = "chat-prompt-rail-label";
  railLabel.className = "chat-prompt-rail-label";
  railLabel.hidden = true;
  surface.append(railLabel);

  const railDotAt = (clientY: number): HTMLElement | null => {
    let best: HTMLElement | null = null;
    let bestDistance = Infinity;
    const rail = promptRail?.getBoundingClientRect();
    for (const dot of promptRail?.querySelectorAll<HTMLElement>("[data-prompt-target]") ?? []) {
      const rect = dot.getBoundingClientRect();
      const centre = (rect.top + rect.bottom) / 2;
      // A rail too long for the transcript has dots scrolled out of it.
      if (rail && (centre < rail.top || centre > rail.bottom)) continue;
      const distance = Math.abs(centre - clientY);
      if (distance < bestDistance) {
        bestDistance = distance;
        best = dot;
      }
    }
    return best;
  };

  const jumpToPrompt = (id: string, smooth: boolean): HTMLElement | null => {
    const node = items.querySelector<HTMLElement>(`[data-chat-item-id="${CSS.escape(id)}"]`);
    if (!node) return null;
    context.pauseFollowing();
    const bounds = timeline.getBoundingClientRect();
    // Land below the scroller's reserved top band — the pinned day separator
    // when there is one — rather than under it.
    const reserved = items.querySelector(".chat-day-separator") ? Number.parseFloat(getComputedStyle(timeline).scrollPaddingTop) || 8 : 8;
    timeline.scrollTo({
      top: timeline.scrollTop + node.getBoundingClientRect().top - bounds.top - reserved,
      behavior: smooth && !reducedMotion() ? "smooth" : "auto",
    });
    return node;
  };

  // Short prompts often land with barely any scroll, so a jump can read as a
  // dead tap. Flash the prompt itself — restarted via reflow so landing on
  // the same prompt twice flashes twice.
  const flashPrompt = (id: string) => {
    const node = items.querySelector<HTMLElement>(`[data-chat-item-id="${CSS.escape(id)}"]`);
    if (!node) return;
    items.querySelector(".is-jump-target")?.classList.remove("is-jump-target");
    void node.offsetWidth;
    node.classList.add("is-jump-target");
  };

  // A finger covers the dot and is gone again at once: the name outlasts it.
  const RAIL_LABEL_LINGER_MS = 2_000;
  let lingering: ReturnType<typeof setTimeout> | undefined;
  const dropRailLabel = () => {
    if (lingering !== undefined) { clearTimeout(lingering); lingering = undefined; }
    railLabel.hidden = true;
  };
  document.addEventListener("pointerdown", event => {
    if (lingering !== undefined && !promptRail?.contains(event.target as Node)) dropRailLabel();
  }, { capture: true, passive: true });
  const nameDot = (dot: HTMLElement) => {
    const rect = dot.getBoundingClientRect();
    if (lingering !== undefined) { clearTimeout(lingering); lingering = undefined; }
    const purpose = document.createElement("small");
    purpose.textContent = "Jump to your message";
    railLabel.replaceChildren(purpose, dot.dataset.prompt ?? "");
    railLabel.style.top = `${(rect.top + rect.bottom) / 2 - surface.getBoundingClientRect().top}px`;
    railLabel.hidden = false;
  };
  // The same label names a dot under the mouse or with keyboard focus.
  const nameDotOf = (event: Event) => {
    const dot = (event.target as Element).closest<HTMLElement>("[data-prompt-target]");
    if (dot && !scrubbedDot) nameDot(dot);
  };
  const unnameDot = () => { if (!scrubbedDot && lingering === undefined) railLabel.hidden = true; };
  // Only a pointer that moves asks for a name. A rail that appears or scrolls
  // under a resting one (Chat opened from the strip at the same edge) is
  // reported as a pointerover too, and as a move that went nowhere.
  let pointerAt: { x: number; y: number } | null = null;
  let pointerMoved = false;
  for (const type of ["pointermove", "pointerdown"] as const) document.addEventListener(type, event => {
    pointerMoved = pointerAt !== null && (pointerAt.x !== event.clientX || pointerAt.y !== event.clientY);
    pointerAt = { x: event.clientX, y: event.clientY };
  }, { capture: true, passive: true });
  promptRail?.addEventListener("pointermove", event => { if (event.pointerType !== "mouse" || !pointerMoved) return; railHeld = true; nameDotOf(event); });
  timeline.addEventListener("scroll", () => { if (!(promptRail?.contains(document.activeElement) && document.activeElement!.matches(":focus-visible"))) unnameDot(); }, { passive: true });
  promptRail?.addEventListener("pointerleave", unnameDot);
  promptRail?.addEventListener("focusin", event => { if ((event.target as Element).matches(":focus-visible")) nameDotOf(event); });
  promptRail?.addEventListener("focusout", unnameDot);

  const scrubTo = (dot: HTMLElement) => {
    promptRail?.querySelector(".is-scrubbing")?.classList.remove("is-scrubbing");
    dot.classList.add("is-scrubbing");
    nameDot(dot);
    jumpToPrompt(dot.dataset.promptTarget!, false);
  };

  let scrubFrame: number | null = null;
  let scrubY = 0;
  let scrubbedDot: HTMLElement | null = null;
  let scrubEndedAt = 0;
  promptRail?.addEventListener("pointerdown", event => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    event.preventDefault();
    promptRail.setPointerCapture(event.pointerId);
    const dot = railDotAt(event.clientY);
    if (dot) {
      scrubbedDot = dot;
      scrubTo(dot);
    }
  });
  promptRail?.addEventListener("pointermove", event => {
    if (!promptRail.hasPointerCapture(event.pointerId)) return;
    scrubY = event.clientY;
    scrubFrame ??= requestAnimationFrame(() => {
      scrubFrame = null;
      // Past the end of a rail that scrolls, on to the next dot.
      const rail = promptRail.getBoundingClientRect();
      const beyond = scrubY < rail.top ? -1 : scrubY > rail.bottom ? 1 : 0;
      if (beyond && scrubbedDot) promptRail.scrollTop += beyond * scrubbedDot.offsetHeight;
      const dot = railDotAt(scrubY);
      if (dot && dot !== scrubbedDot) {
        scrubbedDot = dot;
        scrubTo(dot);
      }
    });
  });
  const endScrub = (event: PointerEvent) => {
    if (!promptRail?.hasPointerCapture(event.pointerId)) return;
    promptRail.releasePointerCapture(event.pointerId);
    if (event.pointerType === "mouse") railLabel.hidden = true;
    else lingering = setTimeout(() => { lingering = undefined; railLabel.hidden = true; }, RAIL_LABEL_LINGER_MS);
    promptRail.querySelector(".is-scrubbing")?.classList.remove("is-scrubbing");
    scrubEndedAt = performance.now();
    const dot = scrubbedDot;
    scrubbedDot = null;
    if (dot?.dataset.promptTarget) flashPrompt(dot.dataset.promptTarget);
  };
  promptRail?.addEventListener("pointerup", endScrub);
  promptRail?.addEventListener("pointercancel", endScrub);
  // Keyboard activation still lands on the click path; a click that trails a
  // finished scrub is the same gesture arriving twice and is dropped.
  promptRail?.addEventListener("click", event => {
    if (performance.now() - scrubEndedAt < 500) return;
    const dot = (event.target as Element).closest<HTMLElement>("[data-prompt-target]");
    if (!dot?.dataset.promptTarget) return;
    jumpToPrompt(dot.dataset.promptTarget, true);
    flashPrompt(dot.dataset.promptTarget);
  });
  items.addEventListener("animationend", event => {
    if (event.animationName === "chat-jump-flash") (event.target as HTMLElement).classList.remove("is-jump-target");
  });

  return { sync: syncPromptRail, syncActive: syncPromptRailActive, jumpTo: jumpToPrompt };
}
