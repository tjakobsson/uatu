// A reversible <dialog> fake for unit tests on linkedom, which has no dialog
// behaviour: `showModal`, `close` and the `open` reflection, with `close`
// firing its event the way browsers do. Browsers queue that event as a task;
// it fires at once here unless `deferCloseEvents` holds it until
// `flushCloseEvents`.
//
// linkedom's element classes are shared by every document in the process (a
// dialog is a plain HTMLElement), so `uninstall` must run once the tests are
// done: left in place, a getter-only `open` breaks `details.open = true` in any
// test file that runs later in the same process.

export type DialogFake = {
  uninstall(): void;
  deferCloseEvents(): void;
  flushCloseEvents(): void;
};

export function installDialogFake(window: any): DialogFake {
  const proto = Object.getPrototypeOf(window.document.createElement("dialog"));
  const saved = (["open", "showModal", "close"] as const).map(key => [key, Object.getOwnPropertyDescriptor(proto, key)] as const);
  let queued: (() => void)[] | null = null;
  Object.defineProperty(proto, "open", {
    configurable: true,
    get(this: Element) {
      return this.hasAttribute("open");
    },
  });
  proto.showModal = function (this: Element) {
    this.setAttribute("open", "");
  };
  proto.close = function (this: Element) {
    if (!this.hasAttribute("open")) return;
    this.removeAttribute("open");
    const fire = () => this.dispatchEvent(new window.Event("close"));
    if (queued) queued.push(fire);
    else fire();
  };
  return {
    uninstall() {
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
