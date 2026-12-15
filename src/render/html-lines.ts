import { fromHtml } from "hast-util-from-html";

type ElementNode = {
  type: string;
  tagName?: string;
  position?: { start: { offset?: number | undefined; line: number }; end: { offset?: number | undefined; line: number } };
  children?: ElementNode[];
  content?: ElementNode;
};

// Annotate an HTML page's elements with the source lines they came from, and
// add the bridge tag, without re-serializing: both are spliced into the
// original text by offset, so every other byte is unchanged.
//
// Each element that has a source position gets ` data-uatu-lines="start-end"`
// (1-based, inclusive) right after the tag name of its start tag. Elements the
// parser implied (an absent `<html>`, `<head>` or `<body>`) have no position
// and get nothing. `bridgeTag` goes first inside an explicit `<head>`, else at
// the start of the document after any doctype (which may follow comments).
export function annotateHtmlLines(source: string, bridgeTag: string): string {
  const insertions: Array<{ at: number; text: string }> = [];
  let head: { start: number } | undefined;

  // A browser drops a leading byte order mark before parsing; the parser here
  // would read it as text and so lose the doctype after it. Parse without it
  // and shift the offsets back.
  const bom = source.startsWith("\ufeff") ? 1 : 0;
  const visit = (node: ElementNode): void => {
    if (node.type === "element" && node.tagName && node.position) {
      const parsed = node.position.start.offset;
      const start = parsed === undefined ? undefined : parsed + bom;
      if (start !== undefined && openingTagAt(source, start, node.tagName)) {
        insertions.push({
          at: start + 1 + node.tagName.length,
          text: ` data-uatu-lines="${node.position.start.line}-${Math.max(node.position.start.line, node.position.end.line)}"`,
        });
        if (node.tagName === "head" && !head) head = { start };
      }
    }
    if (node.content) visit(node.content);
    for (const child of node.children ?? []) visit(child);
  };
  const tree = fromHtml(bom ? source.slice(1) : source) as ElementNode;
  visit(tree);
  // The doctype can follow leading comments and whitespace; the parser knows
  // where it ends. Before it, the bridge would put the page in quirks mode.
  const doctypeEnd = tree.children?.find(child => child.type === "doctype")?.position?.end.offset;
  const bridgeAt = head ? startTagEnd(source, head.start) : doctypeEnd === undefined ? bom : doctypeEnd + bom;
  insertions.push({ at: bridgeAt, text: bridgeTag });
  // Stable by offset: an annotation never shares an offset with the bridge.
  insertions.sort((a, b) => a.at - b.at);

  let result = "";
  let cursor = 0;
  for (const insertion of insertions) {
    result += source.slice(cursor, insertion.at) + insertion.text;
    cursor = insertion.at;
  }
  return result + source.slice(cursor);
}

// Whether `<tagName` really starts at `offset`, in any letter case. The
// parser positions can cover elements whose start tag is not in the text.
function openingTagAt(source: string, offset: number, tagName: string): boolean {
  return source.slice(offset, offset + 1 + tagName.length).toLowerCase() === `<${tagName.toLowerCase()}`;
}

// The offset just after the `>` that ends the start tag at `offset`. A quote
// opens only after `=`, so a stray quote in malformed markup does not hide
// the real end.
function startTagEnd(source: string, offset: number): number {
  let quote: string | undefined;
  let previous = "";
  for (let index = offset + 1; index < source.length; index += 1) {
    const char = source[index]!;
    if (quote) {
      if (char === quote) quote = undefined;
    } else if ((char === '"' || char === "'") && previous === "=") {
      quote = char;
    } else if (char === ">") {
      return index + 1;
    }
    if (!quote && !/\s/.test(char)) previous = char;
  }
  return source.length;
}
