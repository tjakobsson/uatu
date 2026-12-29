import { NumberColumn } from "../number-column";

/**
 * Where ids are in a list, without keeping the ids: a hash table of numbers,
 * at most 16 bytes an id where a Map of the strings costs about 140. Ids with
 * one hash are told apart by whoever asks, from what the list holds.
 */
export class IdTable {
  /** Per bucket the newest index in it, and per index the one before it. */
  private buckets = new Int32Array(64).fill(-1);
  private readonly before = new NumberColumn(Int32Array);
  private readonly hashes = new NumberColumn(Int32Array);

  /** Adds the id at the next index. */
  add(id: string): void {
    if (this.hashes.length === this.buckets.length) this.grow();
    const hash = Bun.hash.xxHash32(id) | 0;
    const bucket = this.bucket(hash);
    this.hashes.push(hash);
    this.before.push(this.buckets[bucket]!);
    this.buckets[bucket] = this.hashes.length - 1;
  }

  /** Every index the id may be at, and no other with its hash is left out. */
  candidates(id: string): number[] {
    const hash = Bun.hash.xxHash32(id) | 0;
    const found: number[] = [];
    for (let index = this.buckets[this.bucket(hash)]!; index >= 0; index = this.before.at(index)) {
      if (this.hashes.at(index) === hash) found.push(index);
    }
    return found;
  }

  private bucket(hash: number): number { return hash & (this.buckets.length - 1); }

  private grow(): void {
    this.buckets = new Int32Array(this.buckets.length * 2).fill(-1);
    for (let index = 0; index < this.hashes.length; index++) {
      const bucket = this.bucket(this.hashes.at(index));
      this.before.set(index, this.buckets[bucket]!);
      this.buckets[bucket] = index;
    }
  }
}

/**
 * Numbers distinct ids in the order they first appear, from hashes alone: two
 * independent ones, 64 bits together. Among four million ids the chance that
 * any two share both is below one in two million.
 */
export class IdNumbers {
  private readonly table = new IdTable();
  private readonly checks = new NumberColumn(Int32Array);

  /** The id's number: a new one the first time it is asked for. */
  of(id: string): number {
    const check = Number(BigInt.asIntN(32, Bun.hash.xxHash3(id)));
    for (const index of this.table.candidates(id)) if (this.checks.at(index) === check) return index;
    this.table.add(id);
    this.checks.push(check);
    return this.checks.length - 1;
  }
}
