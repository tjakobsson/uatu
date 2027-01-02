// The app's keyboard shortcuts in one short list by area, opened from the sidebar's
// header. It states what other modules handle: find/shortcut.ts, terminal/panel.ts,
// preview/diff-navigation.ts, shell/skip-links.ts and the Composer.

import { escapeHtml } from "../shared/html";

type Shortcut = { does: string; keys: string; mac?: string };

const TERMINAL = "Terminal";
const GROUPS: readonly { area: string; shortcuts: readonly Shortcut[] }[] = [
  { area: "Everywhere", shortcuts: [
    { does: "Jump to a surface or another workspace, from the top of the page", keys: "Tab" },
    { does: "Find in the document, chat or terminal", keys: "Ctrl+F", mac: "⌘F" },
    { does: "Next or previous match, while Find is open", keys: "Ctrl+G, Ctrl+Shift+G", mac: "⌘G, ⇧⌘G" },
  ] },
  { area: "Files", shortcuts: [
    { does: "Search in files", keys: "Ctrl+Shift+F", mac: "⇧⌘F" },
    { does: "From a filter to its list, or open the first match", keys: "↓, Enter" },
  ] },
  { area: "Preview", shortcuts: [
    { does: "Next or previous change", keys: "F7, Shift+F7", mac: "F7, ⇧F7" },
  ] },
  { area: "Chat", shortcuts: [
    { does: "Send, or steer a working agent that supports it", keys: "Enter" },
    { does: "Queue a message while the agent works", keys: "Alt+Enter", mac: "⌥Enter" },
  ] },
  { area: TERMINAL, shortcuts: [
    { does: "Show or hide the terminal", keys: "Ctrl+`", mac: "⌃`" },
    { does: "Split the terminal", keys: "Ctrl+Shift+`", mac: "⌃⇧`" },
    { does: "Leave the terminal", keys: "Ctrl+Shift+↑", mac: "⇧⌘↑" },
  ] },
];

export function shortcutsHtml(options: { mac: boolean; terminal: boolean }): string {
  const row = (shortcut: Shortcut) => `<div><dt>${escapeHtml(shortcut.does)}</dt><dd>${(options.mac ? shortcut.mac ?? shortcut.keys : shortcut.keys).split(", ").map(keys => `<kbd>${escapeHtml(keys)}</kbd>`).join(" ")}</dd></div>`;
  const groups = GROUPS.filter(group => options.terminal || group.area !== TERMINAL)
    .map(group => `<h4>${group.area}</h4><dl>${group.shortcuts.map(row).join("")}</dl>`);
  return `<section class="panels-shortcuts" aria-label="Keyboard shortcuts"><h3>Keyboard shortcuts</h3>${groups.join("")}</section>`;
}
