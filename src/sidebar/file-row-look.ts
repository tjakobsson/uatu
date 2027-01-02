// The look of a file row outside the tree. The tree's library draws its rows in
// a shadow root, so a list beside it takes the same icons, Git letters and
// colours from here.

import { createFileTreeIconResolver, getBuiltInSpriteSheet, type GitStatusEntry } from "@pierre/trees";

const icons = createFileTreeIconResolver({ set: "standard", colored: true });

const GIT_LETTERS: Partial<Record<GitStatusEntry["status"], string>> = {
  added: "A", deleted: "D", modified: "M", renamed: "R", untracked: "U",
};

export function gitLetter(status: GitStatusEntry["status"] | undefined): string {
  return (status && GIT_LETTERS[status]) ?? "";
}

/** The icon symbols, once per document: a list that shows file icons holds them. */
export function appendFileIcons(list: HTMLElement): void {
  const template = document.createElement("template");
  template.innerHTML = getBuiltInSpriteSheet("standard");
  list.append(template.content);
}

export function fileIcon(name: string): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", `#${icons.resolveIcon("file-tree-icon-file", name).name}`);
  svg.append(use);
  return svg;
}

// What the tree's palette comes to, under names of the app's own.
const PALETTE = {
  "--file-row-fg": "--trees-fg",
  "--file-row-muted": "--trees-fg-muted",
  "--file-row-ignored": "--trees-git-ignored-color",
  "--file-row-meta": "--uatu-tree-meta-color",
  "--file-row-hover": "--trees-bg-muted",
  "--file-row-selected-bg": "--trees-selected-bg",
  "--file-row-selected-fg": "--trees-selected-fg",
  "--file-row-added": "--trees-git-added-color",
  "--file-row-deleted": "--trees-git-deleted-color",
  "--file-row-modified": "--trees-git-modified-color",
  "--file-row-renamed": "--trees-git-renamed-color",
  "--file-row-untracked": "--trees-git-untracked-color",
};

export function copyTreePalette(tree: HTMLElement, list: HTMLElement): void {
  const style = getComputedStyle(tree);
  for (const [name, source] of Object.entries(PALETTE)) list.style.setProperty(name, style.getPropertyValue(source));
}
