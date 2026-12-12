// A reversible <dialog> fake for unit tests on linkedom, which has no dialog
// behaviour: `showModal`, `close` and the `open` reflection, with `close`
// firing its event the way browsers do. Browsers queue that event as a task;
// it fires at once here unless `deferCloseEvents` holds it until
// `flushCloseEvents`.
//
// linkedom has no focus either. `trackFocus` adds the little a modal dialog
// needs, as Chromium does it: `focus()` and `blur()` move
// `document.activeElement`; `showModal()` remembers what had focus and moves
// it into the dialog (its first control); and `close()` puts focus back on
// what had it before, unless focus has meanwhile gone to another element
// outside the dialog, or that element is no longer focusable (inert, or
// inside something inert). Focus merely dropped to the body is returned.
//
// linkedom's element classes are shared by every document in the process (a
// dialog is a plain HTMLElement), so `uninstall` must run once the tests are
// done: left in place, a getter-only `open` breaks `details.open = true` in any
// test file that runs later in the same process.

export type DialogFake = {
  uninstall(): void;
  deferCloseEvents(): void;
  flushCloseEvents(): void;
  // Model focus from here on (see above); returns every element focus moved
  // to, in order. Undone by `uninstall`.
  trackFocus(): Element[];
};

export function installDialogFake(window: any): DialogFake {
  const proto = Object.getPrototypeOf(window.document.createElement("dialog"));
  const saved = (["open", "showModal", "close"] as const).map(key => [key, Object.getOwnPropertyDescriptor(proto, key)] as const);
  let queued: (() => void)[] | null = null;
  // The focus model, once trackFocus has turned it on.
  let focus: { focused: Element | null; moves: Element[]; undo: () => void } | null = null;
  const previouslyFocused = new WeakMap<Element, Element | null>();
  Object.defineProperty(proto, "open", {
    configurable: true,
    get(this: Element) {
      return this.hasAttribute("open");
    },
  });
  proto.showModal = function (this: Element) {
    this.setAttribute("open", "");
    if (!focus) return;
    previouslyFocused.set(this, focus.focused);
    ((this.querySelector("button, [tabindex]") ?? this) as HTMLElement).focus();
  };
  proto.close = function (this: Element) {
    if (!this.hasAttribute("open")) return;
    this.removeAttribute("open");
    if (focus) {
      const previous = previouslyFocused.get(this) ?? null;
      previouslyFocused.delete(this);
      const stayed = !focus.focused || this.contains(focus.focused);
      if (previous && stayed && !previous.closest("[inert]")) (previous as HTMLElement).focus();
    }
    const fire = () => this.dispatchEvent(new window.Event("close"));
    if (queued) queued.push(fire);
    else fire();
  };
  return {
    trackFocus() {
      if (focus) return focus.moves;
      // Where elements get `focus` and `blur` from, each patched where it is
      // defined, so every element's (an anchor's, a button's) is the model's.
      const owner = (key: "focus" | "blur") => {
        let candidate = Object.getPrototypeOf(window.document.createElement("button"));
        while (candidate && !Object.prototype.hasOwnProperty.call(candidate, key)) candidate = Object.getPrototypeOf(candidate);
        return candidate ?? proto;
      };
      const owners = { focus: owner("focus"), blur: owner("blur") };
      const documentProto = Object.getPrototypeOf(window.document);
      const savedFocus = (["focus", "blur"] as const).map(key => [key, Object.getOwnPropertyDescriptor(owners[key], key)] as const);
      const savedActive = Object.getOwnPropertyDescriptor(documentProto, "activeElement");
      const state = { focused: null as Element | null, moves: [] as Element[], undo: () => {} };
      owners.focus.focus = function (this: Element) {
        state.focused = this;
        state.moves.push(this);
      };
      owners.blur.blur = function (this: Element) {
        if (state.focused === this) state.focused = null;
      };
      Object.defineProperty(documentProto, "activeElement", {
        configurable: true,
        get(this: Document) {
          return state.focused ?? this.body;
        },
      });
      state.undo = () => {
        for (const [key, descriptor] of savedFocus) {
          if (descriptor) Object.defineProperty(owners[key], key, descriptor);
          else Reflect.deleteProperty(owners[key], key);
        }
        if (savedActive) Object.defineProperty(documentProto, "activeElement", savedActive);
        else Reflect.deleteProperty(documentProto, "activeElement");
      };
      focus = state;
      return state.moves;
    },
    uninstall() {
      focus?.undo();
      focus = null;
      queued = null;
      for (const [key, descriptor] of saved) {
        if (descriptor) Object.defineProperty(proto, key, descriptor);
        else Reflect.deleteProperty(proto, key);
      }
    },
    deferCloseEvents() {
      queued = [];
    },
    flushCloseEvents() {
      const due = queued ?? [];
      queued = null;
      for (const fire of due) fire();
    },
  };
}
