// The render page's text snapshot (add-html-view-and-agent-render D7): a
// bounded outline of what the page shows — headings, landmarks, text,
// links, buttons, form fields and images — each with a reference an agent
// passes back to act on or capture that element, the element's tag, id and
// first classes when it has an id or class (`<p#clicks>`, so the agent can
// find it in the source), and the source lines of the nearest
// `[data-uatu-lines]` element when known.
//
// References belong to one page load. Each load draws a random prefix, so a
// reference from before a reload or navigation names nothing on the new
// page and is refused rather than silently meaning another element. Within
// a load an element keeps its reference across snapshots.

import { linesFor } from "./selection";

export const SNAPSHOT_MAX_LINES = 500;
export const SNAPSHOT_MAX_CHARS = 24_000;
const NAME_MAX = 120;
const TEXT_MAX = 300;
const HREF_MAX = 200;
// The element hint (`<tag#id.class>`): no other attribute value is shown.
export const HINT_ID_MAX = 40;
export const HINT_CLASS_MAX = 24;
export const HINT_CLASSES = 2;

export type RefTable = {
  // The element's reference, assigned on first sight.
  refFor(element: Element): string;
  // The connected element a reference names, or null.
  lookup(ref: string): Element | null;
};

export const STALE_REF_MESSAGE = (ref: string) =>
  `Reference ${ref} is not on the current render page (the page changed, reloaded or was reopened); take a fresh render_snapshot.`;

function randomPrefix(): string {
  // 16 letters, picked by a byte's low four bits: each is equally likely.
  const alphabet = "abcdefghijklmnop";
  let prefix = "";
  const bytes = crypto.getRandomValues(new Uint8Array(5));
  for (const byte of bytes) prefix += alphabet[byte & 15];
  return prefix;
}

export function createRefTable(prefix: string = randomPrefix()): RefTable {
  const refs = new WeakMap<Element, string>();
  const elements = new Map<string, WeakRef<Element>>();
  let next = 1;
  return {
    refFor(element) {
      let ref = refs.get(element);
      if (!ref) {
        ref = `${prefix}e${next++}`;
        refs.set(element, ref);
        elements.set(ref, new WeakRef(element));
      }
      return ref;
    },
    lookup(ref) {
      const element = elements.get(ref)?.deref() ?? null;
      return element && element.isConnected ? element : null;
    },
  };
}

const SKIPPED = new Set(["script", "style", "template", "noscript", "head", "meta", "link", "title", "uatu-picker-overlay"]);
// Roles whose children are listed beneath them.
const CONTAINERS = new Set(["banner", "navigation", "main", "complementary", "contentinfo", "form", "region", "article", "dialog", "list", "listitem", "table", "row", "group", "search"]);
// Roles whose content is their name: nothing inside is listed again.
const LEAVES = new Set(["heading", "link", "button", "textbox", "checkbox", "radio", "combobox", "img", "slider", "switch", "tab", "menuitem", "option"]);
const TEXT_TAGS = new Set(["p", "blockquote", "pre", "figcaption", "dt", "dd", "td", "th", "caption", "legend", "label"]);

const collapse = (value: string) => value.replace(/\s+/g, " ").trim();

function clip(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function quote(value: string): string {
  return JSON.stringify(value);
}

const XLINK_NAMESPACE = "http://www.w3.org/1999/xlink";

// A link's target as written: an `a` element's `href`, else (an SVG link)
// its `xlink:href`; null for anything else. `a[href]` alone misses the
// XLink-namespaced attribute.
export function linkHref(element: Element): string | null {
  if (element.localName !== "a") return null;
  return element.getAttribute("href") ?? element.getAttributeNS(XLINK_NAMESPACE, "href");
}

// The link the element is in (itself included), HTML or SVG.
export function closestLink(element: Element): Element | null {
  for (let current: Element | null = element; current; current = current.parentElement) {
    if (linkHref(current) !== null) return current;
  }
  return null;
}

// The element's role: explicit, else implicit from its tag, else null for a
// generic element whose children are listed in its place.
export function roleOf(element: Element): string | null {
  const explicit = element.getAttribute("role")?.trim().split(/\s+/)[0];
  if (explicit && explicit !== "presentation" && explicit !== "none" && explicit !== "generic") return explicit;
  const tag = element.tagName.toLowerCase();
  if (/^h[1-6]$/.test(tag)) return "heading";
  switch (tag) {
    case "a": return linkHref(element) !== null ? "link" : null;
    case "button": case "summary": return "button";
    case "input": {
      const type = (element.getAttribute("type") ?? "").toLowerCase();
      if (type === "hidden") return null;
      if (type === "checkbox") return "checkbox";
      if (type === "radio") return "radio";
      if (type === "range") return "slider";
      if (["button", "submit", "reset", "image"].includes(type)) return "button";
      return "textbox";
    }
    case "textarea": return "textbox";
    case "select": return "combobox";
    case "img": return (element.getAttribute("alt") ?? "").trim() ? "img" : null;
    case "nav": return "navigation";
    case "main": return "main";
    case "aside": return "complementary";
    case "form": return "form";
    case "dialog": return "dialog";
    case "article": return "article";
    case "ul": case "ol": return "list";
    case "li": return "listitem";
    case "table": return "table";
    case "header": return element.parentElement?.closest("article, section, main, aside, nav") ? null : "banner";
    case "footer": return element.parentElement?.closest("article, section, main, aside, nav") ? null : "contentinfo";
    case "section": return element.hasAttribute("aria-label") || element.hasAttribute("aria-labelledby") ? "region" : null;
  }
  if (element.getAttribute("contenteditable") === "true" || element.getAttribute("contenteditable") === "") return "textbox";
  if (TEXT_TAGS.has(tag)) return "text";
  return null;
}

function textOf(element: Element): string {
  return collapse((element as HTMLElement).innerText ?? element.textContent ?? "");
}

function labelledBy(element: Element): string {
  const ids = element.getAttribute("aria-labelledby")?.split(/\s+/).filter(Boolean) ?? [];
  return collapse(ids.map(id => element.ownerDocument.getElementById(id)?.textContent ?? "").join(" "));
}

function fieldLabel(element: Element): string {
  const id = element.getAttribute("id");
  if (id) {
    for (const label of element.ownerDocument.querySelectorAll("label[for]")) {
      if (label.getAttribute("for") === id) return textOf(label);
    }
  }
  const wrapping = element.closest("label");
  return wrapping ? textOf(wrapping) : "";
}

// The accessible name, approximately: aria-label, aria-labelledby, alt,
// a field's label, title, placeholder, then the element's text.
export function nameOf(element: Element, role: string): string {
  const aria = collapse(element.getAttribute("aria-label") ?? "");
  if (aria) return aria;
  const byIds = labelledBy(element);
  if (byIds) return byIds;
  if (role === "img") return collapse(element.getAttribute("alt") ?? element.getAttribute("title") ?? "");
  const tag = element.tagName.toLowerCase();
  if (tag === "input" || tag === "textarea" || tag === "select") {
    const type = (element.getAttribute("type") ?? "").toLowerCase();
    if (tag === "input" && ["button", "submit", "reset"].includes(type)) return collapse((element as HTMLInputElement).value ?? element.getAttribute("value") ?? type);
    return fieldLabel(element) || collapse(element.getAttribute("title") ?? "") || collapse(element.getAttribute("placeholder") ?? "");
  }
  // A container is named only when the page names it; its text is listed
  // beneath it.
  if (CONTAINERS.has(role) && role !== "listitem") return collapse(element.getAttribute("title") ?? "");
  const text = textOf(element);
  return text || collapse(element.getAttribute("title") ?? "");
}

function fieldState(element: Element, role: string): string {
  const parts: string[] = [];
  const field = element as HTMLInputElement;
  if (role === "textbox") {
    const tag = element.tagName.toLowerCase();
    const type = (element.getAttribute("type") ?? "").toLowerCase();
    const value = tag === "input" || tag === "textarea" ? (field.value ?? "") : textOf(element);
    if (type === "password") parts.push(value ? "value=(hidden)" : "empty");
    else parts.push(value ? `value=${quote(clip(value, NAME_MAX))}` : "empty");
  }
  if (role === "checkbox" || role === "radio" || role === "switch") {
    const checked = typeof field.checked === "boolean" ? field.checked : element.hasAttribute("checked");
    parts.push(checked || element.getAttribute("aria-checked") === "true" ? "checked" : "unchecked");
  }
  if (role === "combobox" && element.tagName.toLowerCase() === "select") {
    const select = element as HTMLSelectElement;
    const selected = select.selectedOptions?.[0] ?? select.querySelector("option[selected]");
    if (selected) parts.push(`selected=${quote(clip(collapse(selected.textContent ?? ""), NAME_MAX))}`);
  }
  if (role === "button" && element.getAttribute("aria-expanded")) parts.push(element.getAttribute("aria-expanded") === "true" ? "expanded" : "collapsed");
  if ((field as { disabled?: boolean }).disabled === true || element.getAttribute("aria-disabled") === "true") parts.push("disabled");
  return parts.length ? ` ${parts.join(" ")}` : "";
}

// "boxless" is a display:contents element: checkVisibility says false
// because it has no box, but its children render. It is not described, and
// its children are walked in its place.
type Visibility = "visible" | "hidden" | "boxless";

function visibilityOf(element: Element): Visibility {
  if (element.hasAttribute("hidden") || element.getAttribute("aria-hidden") === "true") return "hidden";
  const check = (element as { checkVisibility?: (options?: object) => boolean }).checkVisibility;
  if (typeof check !== "function" || check.call(element, { visibilityProperty: true })) return "visible";
  const display = element.ownerDocument.defaultView?.getComputedStyle?.(element).display;
  return display === "contents" ? "boxless" : "hidden";
}

// Characters that would make the hint ambiguous on its line, including its
// own separators: `w-1.5` would read as classes `w-1` and `5`.
const HINT_UNSAFE = /[\s<>[\]".#]/;

/**
 * `<tag#id.class1.class2>` for an element with an id or a class, else "".
 * Long ids and classes are clipped; at most two classes, and an id or class
 * the line could not carry is left out. Uatu's own markup (an element with a
 * `uatu-…` class, such as the Markdown wrapper) is not in the source, so it
 * has no hint.
 */
export function elementHint(element: Element): string {
  const classNames = (element.getAttribute("class") ?? "").split(/\s+/).filter(Boolean);
  if (classNames.some(name => name.startsWith("uatu-"))) return "";
  const id = (element.getAttribute("id") ?? "").trim();
  const idPart = id && !HINT_UNSAFE.test(id) ? `#${clip(id, HINT_ID_MAX)}` : "";
  const classes = classNames
    .filter(name => !HINT_UNSAFE.test(name))
    .slice(0, HINT_CLASSES)
    .map(name => `.${clip(name, HINT_CLASS_MAX)}`)
    .join("");
  if (!idPart && !classes) return "";
  return `<${element.tagName.toLowerCase()}${idPart}${classes}>`;
}

export type Snapshot = { outline: string; lines: number; truncated: boolean };

// The outline of `root`'s visible content, one line per element of note.
export function buildSnapshot(root: Element, refs: RefTable): Snapshot {
  const out: string[] = [];
  let chars = 0;
  let truncated = false;

  const push = (depth: number, element: Element, text: string): boolean => {
    if (out.length >= SNAPSHOT_MAX_LINES) { truncated = true; return false; }
    const lines = linesFor(element);
    const hint = elementHint(element);
    const line = `${"  ".repeat(depth)}- ${text}${hint ? ` ${hint}` : ""} [ref=${refs.refFor(element)}]${lines ? ` (lines ${lines.start}-${lines.end})` : ""}`;
    if (chars + line.length + 1 > SNAPSHOT_MAX_CHARS) { truncated = true; return false; }
    out.push(line);
    chars += line.length + 1;
    return true;
  };

  const describe = (element: Element, role: string): string => {
    const name = clip(nameOf(element, role), role === "text" || role === "listitem" ? TEXT_MAX : NAME_MAX);
    let text = role;
    if (role === "heading") {
      const level = /^h([1-6])$/i.exec(element.tagName)?.[1] ?? element.getAttribute("aria-level") ?? "";
      if (level) text += ` ${level}`;
    }
    if (name) text += ` ${quote(name)}`;
    if (role === "link") {
      const href = linkHref(element) ?? "";
      if (href) text += ` → ${clip(href, HREF_MAX)}`;
    }
    return text + fieldState(element, role);
  };

  const walk = (parent: Element, depth: number): boolean => {
    for (const node of Array.from(parent.childNodes)) {
      if (node.nodeType === 3) {
        // Loose text in a generic element (one with no role of its own).
        const text = collapse(node.textContent ?? "");
        if (text && (roleOf(parent) === null || visibilityOf(parent) === "boxless") && !push(depth, parent, `text ${quote(clip(text, TEXT_MAX))}`)) return false;
        continue;
      }
      if (node.nodeType !== 1) continue;
      const element = node as Element;
      if (SKIPPED.has(element.tagName.toLowerCase())) continue;
      const visibility = visibilityOf(element);
      if (visibility === "hidden") continue;
      const role = visibility === "boxless" ? null : roleOf(element);
      if (role === null) {
        if (!walk(element, depth)) return false;
        continue;
      }
      if (role === "text" && !nameOf(element, role)) {
        if (!walk(element, depth)) return false;
        continue;
      }
      if (!push(depth, element, describe(element, role))) return false;
      if (LEAVES.has(role)) continue;
      // Containers list their children beneath them; a text block lists only
      // what can be acted on inside it (its words are already its name).
      if (CONTAINERS.has(role)) {
        if (!walk(element, depth + 1)) return false;
      } else if (!walkActionable(element, depth + 1)) return false;
    }
    return true;
  };

  const walkActionable = (parent: Element, depth: number): boolean => {
    for (const element of Array.from(parent.children)) {
      if (SKIPPED.has(element.tagName.toLowerCase())) continue;
      const visibility = visibilityOf(element);
      if (visibility === "hidden") continue;
      const role = visibility === "boxless" ? null : roleOf(element);
      if (role !== null && role !== "text" && LEAVES.has(role)) {
        if (!push(depth, element, describe(element, role))) return false;
      } else if (!walkActionable(element, depth)) return false;
    }
    return true;
  };

  walk(root, 0);
  if (truncated) out.push(`… (outline truncated at ${out.length} lines; scroll or screenshot an element for more)`);
  return { outline: out.join("\n"), lines: out.length, truncated };
}
