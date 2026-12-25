/** Bounded, instance-owned sharing of immutable reads. Rejections and partial
 * results are evicted so a transient upstream failure can recover on retry. */
export class IndexReadCache<T> {
  private readonly entries = new Map<string, Promise<T>>();
  constructor(private readonly limit: number) {}

  clear(): void {
    this.entries.clear();
  }

  read(key: string, read: () => Promise<T>, complete: (value: T) => boolean = () => true): Promise<T> {
    const existing = this.entries.get(key);
    if (existing) return existing;
    const pending = Promise.resolve().then(read);
    this.entries.set(key, pending);
    while (this.entries.size > this.limit) {
      const oldest = this.entries.keys().next();
      if (!oldest.done) this.entries.delete(oldest.value);
    }
    const evict = () => {
      if (this.entries.get(key) === pending) this.entries.delete(key);
    };
    void pending.then((value) => {
      if (!complete(value)) evict();
    }, evict);
    return pending;
  }
}
