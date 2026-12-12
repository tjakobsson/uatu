// MutationObservers a test can deliver on demand. A test that must know an
// observer has seen a change (or that a change was nothing to it) without
// waiting for the asynchronous delivery installs this on the window the code
// under test reads its MutationObserver from, then calls `flush`, which hands
// every observer made since its pending records at once, as delivery would.

export type MutationObserverControl = {
  // Deliver every pending record now, observer by observer.
  flush(): void;
  uninstall(): void;
};

export function controlMutationObservers(window: any): MutationObserverControl {
  const Base = window.MutationObserver;
  const made: { observer: MutationObserver; callback: MutationCallback }[] = [];
  class Controlled extends Base {
    constructor(callback: MutationCallback) {
      super(callback);
      made.push({ observer: this as unknown as MutationObserver, callback });
    }
  }
  window.MutationObserver = Controlled;
  return {
    flush() {
      for (const { observer, callback } of made) {
        const records = observer.takeRecords();
        if (records.length > 0) callback(records, observer);
      }
    },
    uninstall() {
      window.MutationObserver = Base;
    },
  };
}
