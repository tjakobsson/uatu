// The page's chrome, kept per document: its sticky and fixed elements,
// wherever they are, each with the elements that paint it. Found by one
// page-wide scan, then kept current from what the page changes, which a
// MutationObserver notes (without one, found again on every read). What
// counts as chrome, what paints it, and which changes are the page's are the
// placement's to say (ChromeRules); this unit only owns the cache and when
// it is looked at again.
//
// While a toolbar shows (ChromeHooks.showing), a page that changes all the
// time (a reply streaming into the chat) is never scanned whole again: an
// added element is looked through with its subtree, a removed one leaves
// with its chrome, and a change of text or children inside chrome finds that
// chrome's painting parts again. An attribute change can make any element
// chrome by the page's CSS (a sibling combinator, `:has`), and a style sheet
// change can restyle anything: either marks the cache stale, and the next
// read scans the page again. While no toolbar shows, nothing is noted at
// all, so no node the page lets go is held: any change marks the cache
// stale, and the first read once a toolbar shows again is one full scan.

export type ChromeRules = {
  // Whether an element is page chrome now (sticky or fixed).
  isChrome(element: Element): boolean;
  // The elements that paint a piece of chrome.
  partsOf(chrome: Element): Element[];
  // Whether a change at `node` is no change of the page's (the placement's
  // own writes inside the hosts it places toolbars for).
  ignores(node: Node): boolean;
};

export type ChromeHooks = {
  // Whether a toolbar shows now, asked once per batch of changes.
  showing(): boolean;
  // The page changed while a toolbar shows.
  changed(): void;
};

export class PageChrome {
  private elements: Element[] | null = null;
  private readonly parts = new Map<Element, Element[]>();
  // What changed since the chrome was last read, while a toolbar showed:
  // subtrees to look through, and nodes whose enclosing chrome finds its
  // parts again.
  private readonly addedSubtrees = new Set<Element>();
  private readonly changedWithin = new Set<Node>();
  private readonly observed: boolean;

  constructor(private readonly document: Document, private readonly rules: ChromeRules, hooks: ChromeHooks) {
    const Observer = document.defaultView?.MutationObserver;
    this.observed = Boolean(Observer);
    if (!Observer) return;
    new Observer(records => {
      const page = records.filter(record => !rules.ignores(record.target));
      if (page.length === 0) return;
      if (!hooks.showing()) {
        this.markStale();
        return;
      }
      for (const record of page) this.note(record);
      hooks.changed();
    })
      // Every attribute: the page's CSS can show chrome on any of them (a
      // `data-*` state), not only on a class, a style or `hidden`. And
      // character data: a fixed banner's text alone can grow it.
      .observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
  }

  // The page's chrome now, in document order.
  chrome(): Element[] {
    if (this.elements && this.observed) return (this.elements = this.applyChanges(this.elements));
    return this.scan();
  }

  // The painting parts kept for a piece of chrome, if it is kept.
  partsOf(chrome: Element): Element[] | undefined {
    return this.parts.get(chrome);
  }

  // Drop everything kept: the next read scans the page. Also for a change no
  // mutation reports (a resize past a media query's breakpoint).
  markStale(): void {
    this.elements = null;
    this.parts.clear();
    this.addedSubtrees.clear();
    this.changedWithin.clear();
  }

  private note(record: MutationRecord): void {
    const moved = [...Array.from(record.addedNodes ?? []), ...Array.from(record.removedNodes ?? [])];
    if (record.type === "attributes" || isStyleSheetNode(record.target) || moved.some(holdsStyleSheet)) {
      this.markStale();
      return;
    }
    if (!this.elements) return;
    // Text, or children added or removed: the chrome around the target
    // finds its parts again; an added element is looked through with its
    // subtree.
    this.changedWithin.add(record.target);
    if (record.type !== "childList") return;
    for (const node of Array.from(record.addedNodes)) if (node.nodeType === 1) this.addedSubtrees.add(node as Element);
  }

  private scan(): Element[] {
    const all = this.document.defaultView ? Array.from(this.document.body?.querySelectorAll("*") ?? []) : [];
    this.markStale();
    this.elements = all.filter(element => this.rules.isChrome(element));
    for (const element of this.elements) this.parts.set(element, this.rules.partsOf(element));
    return this.elements;
  }

  // Bring the kept chrome up to date with what changed since it was read:
  // chrome no longer in the page dropped; each added subtree looked through
  // (its chrome added); and every piece of chrome holding a change finds its
  // painting parts again.
  private applyChanges(elements: Element[]): Element[] {
    if (this.addedSubtrees.size === 0 && this.changedWithin.size === 0) return elements;
    const chrome = new Set(elements.filter(element => element.isConnected));
    for (const root of this.addedSubtrees) {
      if (!root.isConnected) continue;
      for (const element of [root, ...Array.from(root.querySelectorAll("*"))]) if (this.rules.isChrome(element)) chrome.add(element);
      this.changedWithin.add(root);
    }
    const reread = new Set<Element>();
    for (const element of chrome) if (!this.parts.has(element)) reread.add(element);
    for (const node of this.changedWithin) {
      for (let element: Element | null = node.nodeType === 1 ? (node as Element) : node.parentElement; element; element = element.parentElement) {
        if (chrome.has(element)) reread.add(element);
      }
    }
    this.addedSubtrees.clear();
    this.changedWithin.clear();
    for (const element of Array.from(this.parts.keys())) if (!chrome.has(element)) this.parts.delete(element);
    for (const element of reread) this.parts.set(element, this.rules.partsOf(element));
    // In document order, as a page-wide scan lists it.
    return Array.from(chrome).sort((a, b) => (a.compareDocumentPosition(b) & DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
  }
}

// `Node.DOCUMENT_POSITION_FOLLOWING`: the other node follows this one.
const DOCUMENT_POSITION_FOLLOWING = 4;

// A style sheet's element (a `<style>`, or a `<link>` whose `rel` names a
// style sheet), or text inside one.
function isStyleSheetNode(node: Node): boolean {
  const element = node.nodeType === 1 ? (node as Element) : node.parentElement;
  const name = element?.tagName.toUpperCase();
  if (name === "STYLE") return true;
  return name === "LINK" && (element!.getAttribute("rel") ?? "").toLowerCase().split(/\s+/).includes("stylesheet");
}

// Whether a node added or removed is a style sheet or holds one anywhere
// in its subtree.
function holdsStyleSheet(node: Node): boolean {
  if (isStyleSheetNode(node)) return true;
  return node.nodeType === 1 && Array.from((node as Element).querySelectorAll("style, link")).some(isStyleSheetNode);
}
