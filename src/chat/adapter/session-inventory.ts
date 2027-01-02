// The picker can display more sessions than the adapter remembers. A list
// proves an id was visible but does not acknowledge lifecycle updates: a
// concurrent reader must still get the update that triggered a refresh.
import { boundedSet } from "../../shared/bounded-map";

const LIMIT = 2_048;

export type InventorySessionMetadata = {
  inWorkspace: boolean;
  parentId: string | null;
  title: string;
  deleted: boolean;
};

function visible(metadata?: InventorySessionMetadata): boolean {
  return metadata?.inWorkspace === true && metadata.parentId === null && !metadata.deleted;
}

export class SessionInventory {
  private readonly listed = new Map<string, true>();
  private readonly records = new Map<string, InventorySessionMetadata>();
  private evicted = false;

  constructor(private readonly invalidate: () => void) {}

  shown(id: string): void {
    if (boundedSet(this.listed, id, true, LIMIT) !== undefined) this.evicted = true;
  }

  observe(id: string, next: InventorySessionMetadata, sparse = false): void {
    const previous = this.records.get(id);
    if (boundedSet(this.records, id, next, LIMIT) !== undefined) this.evicted = true;
    if (next.deleted) {
      // Sparse deletions have no directory or parent and can't vouch for
      // an unseen session. A complete record can describe the old entry.
      const described = sparse ? this.listed.has(id) : next.inWorkspace && next.parentId === null;
      if (!previous?.deleted && (visible(previous) || described)) this.invalidate();
      return;
    }
    if (visible(previous) !== visible(next) || (visible(next) && previous?.title !== next.title)) this.invalidate();
  }

  departed(id: string): void {
    const previous = this.records.get(id);
    this.records.delete(id);
    // After eviction an unknown id might still be visible on a client.
    // Trigger a scoped refresh rather than leave a stale option behind.
    if (this.listed.delete(id) || visible(previous) || (!previous && this.evicted)) this.invalidate();
  }
}
