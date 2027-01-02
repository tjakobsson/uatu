import { describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";

import { attachRadioKeys, syncRadioTabStop } from "./radio-group";

function group(html: string) {
  const { document, window } = parseHTML(`<html><body><div role="radiogroup">${html}</div></body></html>`);
  const element = document.querySelector("div") as unknown as HTMLElement;
  const radio = (name: string) => element.querySelector<HTMLElement>(`[data-name="${name}"]`)!;
  const clicked: string[] = [];
  for (const button of element.querySelectorAll<HTMLElement>("button")) {
    button.focus = () => {};
    button.addEventListener("click", () => clicked.push(button.dataset.name!));
  }
  attachRadioKeys(element);
  const press = (name: string, key: string, modifiers: object = {}) => {
    const event = Object.assign(new window.Event("keydown", { bubbles: true, cancelable: true }), { key, ...modifiers });
    radio(name).dispatchEvent(event as unknown as Event);
    return event.defaultPrevented;
  };
  const stops = () => [...element.querySelectorAll("button")].map(button => button.getAttribute("tabindex"));
  return { element, clicked, press, stops };
}

const radio = (name: string, attributes = "") => `<button role="radio" data-name="${name}" ${attributes}></button>`;

describe("radio group", () => {
  test("the checked radio is the one Tab stop, or the first when none is checked", () => {
    const checked = group(radio("a") + radio("b", 'aria-checked="true"') + radio("c"));
    syncRadioTabStop(checked.element);
    expect(checked.stops()).toEqual(["-1", "0", "-1"]);

    const none = group(radio("a") + radio("b"));
    syncRadioTabStop(none.element);
    expect(none.stops()).toEqual(["0", "-1"]);
  });

  test("arrow keys choose the next shown radio and wrap around", () => {
    const { clicked, press } = group(radio("a") + radio("b", "hidden") + radio("c"));
    expect(press("a", "ArrowRight")).toBe(true);
    press("c", "ArrowDown");
    press("a", "ArrowLeft");
    expect(clicked).toEqual(["c", "a", "c"]);
  });

  test("other keys and shortcuts pass through", () => {
    const { clicked, press } = group(radio("a") + radio("b"));
    expect(press("a", "Enter")).toBe(false);
    expect(press("a", "ArrowRight", { altKey: true })).toBe(false);
    expect(clicked).toEqual([]);
  });
});
