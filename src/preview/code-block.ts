// Code-block adornments: line-number gutters and copy buttons for any
// `<pre><code>` block inside the preview. Extracted from `app.ts` so the
// rendering-time DOM massaging lives with the rest of the preview pipeline.

import { writeClipboardText } from "../shared/clipboard";
import { codeBlockCopyText } from "../shared/code-copy";
import { splitHighlightedLines } from "./highlight-lines";

// Restructure each <pre><code> in the container into one `.uatu-cl` block per
// source line, carrying its line number in a `data-ln` attribute. The number
// is rendered via CSS (`.uatu-cl::before { content: attr(data-ln) }`), NOT as
// a DOM node, so `code.textContent` stays exactly equal to the source — which
// keeps copy-to-clipboard working without changes. Real `\n` text nodes are reinserted between lines
// so that text content is preserved; `<code>` is set to `white-space: normal`
// in CSS so those separators collapse visually while each `.uatu-cl` keeps
// `white-space: pre` (or `pre-wrap` when wrapped).
//
// Per-line blocks are what let the wrap mode keep line numbers truthful: a
// wrapped line's number stays pinned to the top of its (multi-row) block.
export function attachLineNumbers(container: HTMLElement) {
  const blocks = container.querySelectorAll<HTMLPreElement>("pre");
  blocks.forEach(pre => {
    const code = pre.querySelector<HTMLElement>("code");
    if (!code) {
      return;
    }
    if (code.querySelector(".uatu-cl")) {
      return;
    }

    const raw = code.textContent ?? "";
    const hadTrailingNewline = raw.endsWith("\n");
    const lines = splitHighlightedLines(code.innerHTML);
    // A trailing newline yields a final empty fragment; drop it so the line
    // count matches the source (mirrors the old `replace(/\n$/, "")`), but
    // keep the newline itself in the text content (handled below).
    if (hadTrailingNewline && lines.length > 1 && lines[lines.length - 1] === "") {
      lines.pop();
    }

    const fragment = document.createDocumentFragment();
    lines.forEach((lineHtml, index) => {
      const lineEl = document.createElement("span");
      lineEl.className = "uatu-cl";
      // The line number is drawn from `data-ln` via CSS `::before`, not as a
      // DOM node, so it stays out of `code.textContent` (and out of copies).
      // Known trade-off vs the old `aria-hidden` gutter span:
      // some screen readers announce CSS-generated content, so the number
      // may be read before each line. Accepted for a developer review tool;
      // there is no portable way to `aria-hidden` a pseudo-element's content.
      lineEl.setAttribute("data-ln", String(index + 1));
      lineEl.innerHTML = lineHtml;
      fragment.appendChild(lineEl);
      // Separator newline after every line except the last, plus one extra
      // after the last line when the source ended with a newline. Keeps
      // `code.textContent === raw`.
      if (index < lines.length - 1 || hadTrailingNewline) {
        fragment.appendChild(document.createTextNode("\n"));
      }
    });

    code.textContent = "";
    code.appendChild(fragment);

    // Reserve gutter width for the widest line number (in ch) plus padding.
    const digits = String(lines.length).length;
    pre.style.setProperty("--uatu-ln-width", `calc(${digits}ch + var(--uatu-ln-gap, 1.4rem))`);
    pre.classList.add("has-line-numbers");
  });
}

// Toggle soft word-wrap on every whole-file source block in the container.
// Wrap is purely a CSS concern (`.uatu-source-pre.is-wrapped`), so this just
// flips a class — no re-render, no structural change. Called on mount (to
// reflect the persisted preference) and whenever the Wrap toggle changes.
export function applySourceWrap(container: HTMLElement, wrap: boolean): void {
  container.querySelectorAll<HTMLPreElement>("pre.uatu-source-pre").forEach(pre => {
    pre.classList.toggle("is-wrapped", wrap);
  });
}

// Not on a whole file: the toolbar's Copy copies that.
export function attachCopyButtons(container: HTMLElement) {
  const blocks = container.querySelectorAll<HTMLPreElement>("pre:not(.uatu-source-pre)");
  blocks.forEach(pre => {
    const code = pre.querySelector<HTMLElement>("code");
    if (!code) {
      return;
    }
    if (pre.querySelector(".code-copy")) {
      return;
    }

    const button = document.createElement("button");
    button.type = "button";
    button.className = "code-copy";
    button.setAttribute("aria-label", "Copy code to clipboard");
    button.title = "Copy to clipboard";
    button.textContent = "Copy";

    button.addEventListener("click", async event => {
      event.preventDefault();
      const text = codeBlockCopyText(pre, code);
      if (await writeClipboardText(text)) {
        flashCopyButton(button, "Copied!", "is-copied");
      } else {
        flashCopyButton(button, "Failed", "is-failed");
      }
    });

    // Whether the first line reaches under the button (styles.css). A tab
    // counts as its widest, a wide character as the two columns it takes.
    const firstLine = (code.textContent ?? "").split("\n", 1)[0]!.replace(/\t/g, "        ").replace(/[\u1100-\uffff]/g, "  ");
    pre.style.setProperty("--first-line-length", String(firstLine.length));
    pre.appendChild(button);
  });
}

function flashCopyButton(button: HTMLButtonElement, label: string, modifier: string) {
  button.textContent = label;
  button.classList.add(modifier);
  announceCopy(modifier === "is-copied");
  window.setTimeout(() => {
    button.textContent = "Copy";
    button.classList.remove(modifier);
  }, 1500);
}

/** Says what a Copy button shows for a moment, to a reader who cannot see it. */
export function announceCopy(copied: boolean): void {
  const status = document.getElementById("copy-status");
  if (!status) return;
  // Emptied first: a second Copy is news too.
  status.textContent = "";
  requestAnimationFrame(() => { status.textContent = copied ? "Copied to clipboard" : "Could not copy to clipboard"; });
}
