// Whether the target of `reference` is garbage-collected: waits for the
// collection it reports, a macrotask at a time, with a forced collection
// each turn, up to `attempts` turns. A target still held never goes, and the
// cap ends the wait. Each check follows that turn's collection, since
// `deref()` keeps its target alive until the turn ends.
export async function collected(reference: WeakRef<object>, attempts = 50): Promise<boolean> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 0));
    Bun.gc(true);
    if (reference.deref() === undefined) return true;
  }
  return false;
}
