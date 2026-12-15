// The render page's interactions (add-html-view-and-agent-render D7):
// click, fill, press and scroll, performed by the frame bridge inside the
// sandboxed page for an agent.
//
// The page's own handlers run as they would for a user, but nothing leaves
// the sandbox. Forms cannot submit and popups cannot open (the iframe's
// sandbox). A link click is followed only within the view's token path: a
// workspace page loads in the render page (Markdown, AsciiDoc and SVG
// through the render wrapper), while a link to anywhere else is cancelled
// and reported. Every action reports what changed: a navigation, the DOM
// mutations it caused, and the scroll position.

import { isRenderWrapperPath, renderPagePath, renderWrapperUrl } from "../../shared/render-wrapper-url";
import { nameOf, roleOf } from "./snapshot";

export type Navigation =
  | { kind: "page"; url: string }
  | { kind: "hash"; url: string }
  | { kind: "external-blocked"; url: string };

export type ActionOutcome = { summary: string; navigation?: Navigation };

// How long an action's effects are given to show before it reports.
const SETTLE_MS = 150;

const TOKEN_PREFIX = /^(.*\/html-view\/[^/]+\/(?:w|x|wn|xn)\/)/;

// The view's token path (`…/html-view/<token>/<mode>/`) in `href`, or null.
export function tokenPathOf(href: string): string | null {
  try {
    return TOKEN_PREFIX.exec(new URL(href).pathname)?.[1] ?? null;
  } catch {
    return null;
  }
}

// Where following `target` from a page at `current` leads: within the same
// document, to another page of the view (rewritten to the render wrapper
// for a file it shows), or outside the view.
export function classifyLink(target: string, current: string): Navigation {
  const here = new URL(current);
  let url: URL;
  try {
    url = new URL(target, current);
  } catch {
    return { kind: "external-blocked", url: target };
  }
  const tokenPath = tokenPathOf(current);
  if (url.origin !== here.origin || !tokenPath || !url.pathname.startsWith(tokenPath)) return { kind: "external-blocked", url: url.href };
  if (url.pathname === here.pathname && url.search === here.search && url.hash) return { kind: "hash", url: url.href };
  const wrapper = isRenderWrapperPath(url.pathname) ? renderWrapperUrl(`${url.origin}${url.pathname}`) : null;
  if (wrapper) return { kind: "page", url: `${wrapper}${url.hash}` };
  return { kind: "page", url: url.href };
}

// A navigation in words for the agent, from a page at `current`. The view's
// URLs carry its capability token, so a followed link is named by the
// workspace file it loads, and a blocked Uatu address is not spelled out.
export function describeNavigation(navigation: Navigation, current: string): string {
  if (navigation.kind === "hash") return `moved to ${new URL(navigation.url).hash}`;
  if (navigation.kind === "page") {
    const path = renderPagePath(navigation.url);
    const hash = path ? new URL(navigation.url).hash : "";
    return path ? `Navigating to ${path}${hash}.` : "Navigating to another page of the workspace.";
  }
  let sameOrigin = true;
  try {
    sameOrigin = new URL(navigation.url).origin === new URL(current).origin;
  } catch { /* unparseable: not spelled out */ }
  return sameOrigin
    ? "The link leads to a Uatu address outside this page's view and was not followed."
    : `The link leads outside the workspace (${navigation.url}) and was not followed.`;
}

function label(element: Element): string {
  const role = roleOf(element) ?? element.tagName.toLowerCase();
  const name = nameOf(element, role).slice(0, 80);
  return name ? `${role} ${JSON.stringify(name)}` : role;
}

const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

export type ActionContext = {
  window: Window;
  // The element the last fill targeted: where a key press goes, since the
  // render frame is inert and its elements never take focus.
  keyTarget: Element | null;
};

// Counts DOM mutations and notes title and scroll while `run` and the
// settle period pass, then words the change.
async function observe(context: ActionContext, run: () => Navigation | undefined | void): Promise<{ navigation?: Navigation; change: string }> {
  const doc = context.window.document;
  let mutations = 0;
  const observer = new MutationObserver(records => { mutations += records.length; });
  observer.observe(doc.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
  const title = doc.title;
  const scrollY = Math.round(context.window.scrollY);
  let navigation: Navigation | undefined;
  try {
    navigation = run() ?? undefined;
  } finally {
    if (navigation?.kind !== "page") await wait(SETTLE_MS);
    mutations += observer.takeRecords().length;
    observer.disconnect();
  }
  if (navigation && navigation.kind !== "hash") return { navigation, change: describeNavigation(navigation, context.window.location.href) };
  const changes: string[] = [];
  if (doc.title !== title) changes.push(`title is now ${JSON.stringify(doc.title)}`);
  if (Math.round(context.window.scrollY) !== scrollY) changes.push(`scrolled to y=${Math.round(context.window.scrollY)}`);
  if (navigation?.kind === "hash") changes.push(describeNavigation(navigation, context.window.location.href));
  if (mutations > 0) changes.push(`${mutations} DOM change${mutations === 1 ? "" : "s"}`);
  return { navigation, change: changes.length ? `The page changed: ${changes.join(", ")}.` : "No visible change." };
}

export async function clickElement(context: ActionContext, element: Element): Promise<ActionOutcome> {
  const win = context.window;
  element.scrollIntoView?.({ block: "center", inline: "nearest" });
  const anchor = element.closest("a[href]") as HTMLAnchorElement | null;
  // Named as it was clicked: a handler may change the name.
  const clicked = label(element);
  const { navigation, change } = await observe(context, () => {
    let decided: Navigation | undefined;
    let clickEvent: Event | null = null;
    let assign = false;
    // Capturing on the window, so it decides before any page handler can
    // stop the event: a link out of the view is cancelled at once (page
    // handlers still run). The link is resolved as the browser resolves it,
    // against the document's base URL (a <base> element moves it).
    const guard = (event: Event) => {
      if (!anchor || !anchor.contains(event.target as Node)) return;
      clickEvent = event;
      const href = anchor.getAttribute("href") ?? "";
      let resolved = href;
      try { resolved = new URL(href, win.document.baseURI).href; } catch { /* classified as written */ }
      decided = classifyLink(resolved, win.location.href);
      if (decided.kind === "external-blocked") {
        event.preventDefault();
      } else if (decided.kind === "page") {
        // A link the wrapper shows, or one aimed at another browsing
        // context (which the sandbox would not open), is cancelled now.
        const target = (anchor.getAttribute("target") ?? "").toLowerCase();
        if (decided.url !== resolved || (target !== "" && target !== "_self")) {
          event.preventDefault();
          assign = true;
        }
      }
    };
    // Bubbling on the window, after the page's handlers: a page link nobody
    // cancelled is cancelled here and followed by hand to the URL the guard
    // classified, so a handler that rewrites the link cannot move it. A
    // click the page cancelled (a script router, say) stays put. (A handler
    // that stops propagation without cancelling leaves the browser to follow
    // the link, which resolves to the same classified URL.)
    const follow = (event: Event) => {
      if (event !== clickEvent || decided?.kind !== "page" || assign || event.defaultPrevented) return;
      event.preventDefault();
      assign = true;
    };
    win.addEventListener("click", guard, { capture: true });
    win.addEventListener("click", follow);
    try {
      const init = { bubbles: true, cancelable: true, composed: true, view: win };
      element.dispatchEvent(new PointerEvent("pointerdown", init));
      element.dispatchEvent(new MouseEvent("mousedown", init));
      element.dispatchEvent(new PointerEvent("pointerup", init));
      element.dispatchEvent(new MouseEvent("mouseup", init));
      if (typeof (element as HTMLElement).click === "function") (element as HTMLElement).click();
      else element.dispatchEvent(new MouseEvent("click", init));
    } finally {
      win.removeEventListener("click", guard, { capture: true });
      win.removeEventListener("click", follow);
    }
    const followed = decided as Navigation | undefined;
    if (followed?.kind === "page") {
      if (assign) win.location.assign(followed.url);
      // A page handler that cancelled the click kept the page (a script
      // router, say).
      else if ((clickEvent as Event | null)?.defaultPrevented) return undefined;
    }
    return followed;
  });
  return { summary: `Clicked ${clicked}. ${change}`, ...(navigation ? { navigation } : {}) };
}

// A value set through the element's own prototype setter, so frameworks
// that track the property (React's value tracker) see the change.
function setNativeValue(element: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const prototype = Object.getPrototypeOf(element) as object;
  const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
  if (setter) setter.call(element, value);
  else element.value = value;
}

export async function fillElement(context: ActionContext, element: Element, text: string): Promise<ActionOutcome> {
  const win = context.window;
  const tag = element.tagName.toLowerCase();
  const field = element as HTMLInputElement;
  const type = (element.getAttribute("type") ?? "").toLowerCase();
  if (tag === "input" && ["checkbox", "radio", "button", "submit", "reset", "image", "file", "hidden"].includes(type)) {
    throw new Error(`${label(element)} cannot be filled; use render_click.`);
  }
  if ((tag === "input" || tag === "textarea" || tag === "select") && (field.disabled || (field as HTMLInputElement).readOnly)) {
    throw new Error(`${label(element)} is disabled or read-only.`);
  }
  element.scrollIntoView?.({ block: "center", inline: "nearest" });
  const filled = label(element);
  const { change } = await observe(context, () => {
    if (tag === "input" || tag === "textarea") {
      setNativeValue(field, text);
    } else if (tag === "select") {
      const select = element as HTMLSelectElement;
      const option = Array.from(select.options).find(candidate => candidate.value === text || candidate.textContent?.trim() === text.trim());
      if (!option) throw new Error(`${label(element)} has no option ${JSON.stringify(text)}.`);
      select.value = option.value;
    } else if (element.getAttribute("contenteditable") === "true" || element.getAttribute("contenteditable") === "" || (element as HTMLElement).isContentEditable) {
      element.textContent = text;
    } else {
      throw new Error(`${label(element)} is not a fillable field.`);
    }
    element.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertReplacementText", data: text }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
    context.keyTarget = element;
    (element as HTMLElement).focus?.({ preventScroll: true });
    void win;
  });
  return { summary: `Filled ${filled} with ${JSON.stringify(text.length > 80 ? `${text.slice(0, 79)}…` : text)}. ${change}` };
}

const MODIFIERS = new Set(["Shift", "Control", "Alt", "Meta"]);

// `Enter`, `a`, `Shift+Tab`, `Control+a`: modifiers then one key.
export function parseKey(spec: string): { key: string; shiftKey: boolean; ctrlKey: boolean; altKey: boolean; metaKey: boolean } | null {
  const parts = spec.split("+");
  // A trailing "+" names the plus key itself.
  if (spec.endsWith("++")) parts.splice(-2, 2, "+");
  const key = parts.pop();
  if (!key || parts.some(part => !MODIFIERS.has(part))) return null;
  if (key.length > 1 && !/^[A-Z][A-Za-z0-9]*$/.test(key)) return null;
  return { key, shiftKey: parts.includes("Shift"), ctrlKey: parts.includes("Control"), altKey: parts.includes("Alt"), metaKey: parts.includes("Meta") };
}

function codeFor(key: string): string {
  if (/^[a-z]$/i.test(key)) return `Key${key.toUpperCase()}`;
  if (/^[0-9]$/.test(key)) return `Digit${key}`;
  if (key === " ") return "Space";
  return key;
}

export async function pressKey(context: ActionContext, spec: string): Promise<ActionOutcome> {
  const parsed = parseKey(spec);
  if (!parsed) throw new Error(`Unrecognized key ${JSON.stringify(spec)}; use a key name such as Enter, Tab, ArrowDown or a, optionally with Shift+, Control+, Alt+ or Meta+.`);
  const doc = context.window.document;
  const target = context.keyTarget?.isConnected ? context.keyTarget : (doc.activeElement ?? doc.body);
  const { change } = await observe(context, () => {
    const init = { ...parsed, code: codeFor(parsed.key), bubbles: true, cancelable: true, composed: true, view: context.window };
    const proceed = target.dispatchEvent(new KeyboardEvent("keydown", init));
    const printable = parsed.key.length === 1 && !parsed.ctrlKey && !parsed.metaKey && !parsed.altKey;
    if (proceed && (printable || parsed.key === "Enter")) target.dispatchEvent(new KeyboardEvent("keypress", init));
    // A printable key types into a text field, as it would for a user.
    const tag = target.tagName.toLowerCase();
    if (proceed && printable && (tag === "input" || tag === "textarea")) {
      const field = target as HTMLInputElement;
      setNativeValue(field, `${field.value}${parsed.key}`);
      target.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertText", data: parsed.key }));
    }
    target.dispatchEvent(new KeyboardEvent("keyup", init));
  });
  return { summary: `Pressed ${spec} on ${label(target)}. ${change}` };
}

export async function scrollPage(context: ActionContext, options: { dy: number } | { element: Element }): Promise<ActionOutcome> {
  const win = context.window;
  const { change } = await observe(context, () => {
    if ("dy" in options) win.scrollBy({ top: options.dy, behavior: "instant" as ScrollBehavior });
    else options.element.scrollIntoView({ block: "start", behavior: "instant" as ScrollBehavior });
  });
  const doc = win.document.documentElement;
  const max = Math.max(0, Math.round(doc.scrollHeight - win.innerHeight));
  const target = "dy" in options ? `by ${options.dy}px` : `to ${label(options.element)}`;
  return { summary: `Scrolled ${target}; now at y=${Math.round(win.scrollY)} of ${max}. ${change}` };
}
