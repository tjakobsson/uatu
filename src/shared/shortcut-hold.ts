// A modal that owns the keyboard (the workspace switcher) registers here, and
// the modules whose shortcuts act on the surfaces behind it (find and project
// search, the terminal panel) ask before acting, so neither side imports the
// other. While it holds, those shortcuts leave the covered surfaces alone; the
// browser's own handling of the key is not touched.
let held: () => boolean = () => false;

export function holdShortcutsWhile(predicate: (() => boolean) | null): void {
  held = predicate ?? (() => false);
}

export function shortcutsHeld(): boolean {
  return held();
}
