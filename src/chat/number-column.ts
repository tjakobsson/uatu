/**
 * A growing list of numbers in typed arrays: 4 or 8 bytes a number, outside
 * the garbage-collected heap. A plain array takes 8, up to half as much again
 * while it has room to grow, and as much a second time while it is copied. A
 * long conversation keeps a dozen numbers per row.
 */

type Page = Int32Array | Uint32Array | Float64Array;

/** Numbers per page. Only the first page is ever smaller: it doubles, so a
 * short list stays small. */
const PAGE = 8192;
const FIRST = 16;

export class NumberColumn {
  private readonly pages: Page[] = [];
  private count = 0;

  /** `Page` holds every value added: Int32Array, Uint32Array or, for sizes
   * past 32 bits, Float64Array. */
  constructor(private readonly Page: new (length: number) => Page) {}

  get length(): number { return this.count; }

  /** The number at an index below `length`. */
  at(index: number): number { return this.pages[Math.floor(index / PAGE)]![index % PAGE]!; }

  set(index: number, value: number): void { this.pages[Math.floor(index / PAGE)]![index % PAGE] = value; }

  push(value: number): void {
    const index = this.count % PAGE;
    if (index === 0) this.pages.push(new this.Page(this.count === 0 ? FIRST : PAGE));
    else if (this.count < PAGE && index === this.pages[0]!.length) {
      const larger = new this.Page(index * 2);
      larger.set(this.pages[0]!);
      this.pages[0] = larger;
    }
    this.pages[this.pages.length - 1]![index] = value;
    this.count++;
  }
}
