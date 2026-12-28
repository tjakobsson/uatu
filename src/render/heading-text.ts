import type { Nodes } from "hast";

// Use the sanitized tree before serialization: text nodes already contain
// decoded characters, and neither attributes nor markup contribute text.
function textContent(node: Nodes): string {
  if (node.type === "text") return node.value;
  return "children" in node ? node.children.map(textContent).join("") : "";
}

// A raw HTML heading counts, but a heading-like line in a code fence does
// not. An empty first h1 still wins over later headings.
export function firstHeadingText(node: Nodes): string | undefined {
  if (node.type === "element" && node.tagName === "h1") return textContent(node).trim();
  if ("children" in node) {
    for (const child of node.children) {
      const heading = firstHeadingText(child);
      if (heading !== undefined) return heading;
    }
  }
  return undefined;
}
