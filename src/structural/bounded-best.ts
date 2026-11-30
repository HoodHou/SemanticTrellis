/**
 * Keeps the best `limit` items of a stream, in ascending comparator order.
 *
 * Items that compare equal keep their arrival order, so the result equals a
 * stable sort of the whole stream followed by a slice.
 */
export class BoundedBest<T> {
  private readonly items: T[] = [];

  constructor(
    private readonly limit: number,
    private readonly compare: (left: T, right: T) => number,
  ) {}

  get full(): boolean {
    return this.items.length >= this.limit;
  }

  get worst(): T | undefined {
    return this.items[this.items.length - 1];
  }

  offer(item: T): void {
    const last = this.items[this.items.length - 1];
    if (this.full && last !== undefined && this.compare(item, last) >= 0) return;
    let low = 0;
    let high = this.items.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      const candidate = this.items[middle];
      if (candidate !== undefined && this.compare(candidate, item) <= 0) low = middle + 1;
      else high = middle;
    }
    this.items.splice(low, 0, item);
    if (this.items.length > this.limit) this.items.pop();
  }

  values(): T[] {
    return [...this.items];
  }
}
