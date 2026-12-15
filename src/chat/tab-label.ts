// The touch Chat tab's accessible name: "Chat", then each part that has
// something to say. Two owners write it: the conversation inventory (new
// conversations) and the viewing indicator (a render page is open). Each sets
// only its own part, kept on the tab as a data attribute, so neither erases
// the other's.

export type ChatTabLabelPart = "inventory" | "viewing";

const PARTS: readonly ChatTabLabelPart[] = ["inventory", "viewing"];

export function setChatTabLabelPart(tab: Element, part: ChatTabLabelPart, text: string | null): void {
  if (text) tab.setAttribute(`data-label-${part}`, text);
  else tab.removeAttribute(`data-label-${part}`);
  const said = PARTS.map(name => tab.getAttribute(`data-label-${name}`)).filter(Boolean);
  tab.setAttribute("aria-label", ["Chat", ...said].join(", "));
}
