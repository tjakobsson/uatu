/**
 * Where ids are in a list, without keeping the ids: a hash table of numbers,
 * about 24 bytes an id where a Map of the strings costs six times that. Ids
 * with one hash are told apart by whoever asks, from what the list holds.
 */
export class IdTable {
  /** Per bucket the newest index in it, and per index the one before it. */
  private buckets = new Int32Array(64).fill(-1);
  private readonly before: number[] = [];
  private readonly hashes: number[] = [];

  /** Adds the id at the next index. */
  add(id: string): void {
    if (this.hashes.length === this.buckets.length) this.grow();
    this.hashes.push(Bun.hash.xxHash32(id) | 0);
    this.link(this.hashes.length - 1);
  }

  /** Every index the id may be at, and no other with its hash is left out. */
  candidates(id: string): number[] {
    const hash = Bun.hash.xxHash32(id) | 0;
    const found: number[] = [];
    for (let index = this.buckets[this.bucket(hash)]!; index >= 0; index = this.before[index]!) {
      if (this.hashes[index] === hash) found.push(index);
    }
    return found;
  }

  private bucket(hash: number): number { return hash & (this.buckets.length - 1); }

  private link(index: number): void {
    const bucket = this.bucket(this.hashes[index]!);
    this.before[index] = this.buckets[bucket]!;
    this.buckets[bucket] = index;
  }

  private grow(): void {
    this.buckets = new Int32Array(this.buckets.length * 2).fill(-1);
    for (let index = 0; index < this.hashes.length; index++) this.link(index);
  }
}
