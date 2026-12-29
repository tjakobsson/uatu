// Tells listeners that the set of known documents may have changed: a live
// patch or snapshot was applied to appState.roots (shell/events.ts). For
// views that hold references to documents by path, such as the review
// panel's "file missing" flag.

const listeners = new Set<() => void>();

export function onDocumentsChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function notifyDocumentsChanged(): void {
  for (const listener of listeners) listener();
}
