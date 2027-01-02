// The keyboard side of a radio group made of buttons: one Tab stop, on the
// checked radio, and arrow keys that move the focus and the choice together.
// Each radio keeps its own click handler, which is what an arrow key runs.

function shownRadios(group: Element): HTMLElement[] {
  return [...group.querySelectorAll<HTMLElement>('[role="radio"]')].filter(radio => !radio.hasAttribute("hidden"));
}

/** Put the group's Tab stop on its checked radio. Call after `aria-checked` or `hidden` changed. */
export function syncRadioTabStop(group: Element): void {
  const radios = shownRadios(group);
  const stop = radios.find(radio => radio.getAttribute("aria-checked") === "true") ?? radios[0];
  for (const radio of radios) radio.setAttribute("tabindex", radio === stop ? "0" : "-1");
}

const STEPS: Record<string, number> = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };

export function attachRadioKeys(group: HTMLElement): void {
  group.addEventListener("keydown", event => {
    const step = STEPS[event.key];
    if (step === undefined || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const radios = shownRadios(group);
    // From the focused radio: the checked one may still be loading its view.
    const from = radios.findIndex(radio => radio === event.target);
    if (from === -1) return;
    event.preventDefault();
    const next = radios[(from + step + radios.length) % radios.length]!;
    // Beside the one that had it, so in view; a pinned header must not scroll its page.
    next.focus({ preventScroll: true });
    next.click();
  });
}
