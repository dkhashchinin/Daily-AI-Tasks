/**
 * Request coalescing / singleflight (task 4, section 4).
 *
 * Identical in-flight requests share one execution: the first caller runs the
 * factory, all others await the same promise. On error every waiter receives
 * the same rejection; the key is cleared so the next request can start fresh.
 */

export class Coalescer {
  private readonly inflight = new Map<string, Promise<unknown>>();
  private coalescedCount = 0;

  /**
   * Runs `factory` under `key`. Concurrent calls with the same key await the
   * first execution instead of starting their own.
   */
  run<T>(key: string, factory: () => Promise<T>): { promise: Promise<T>; coalesced: boolean } {
    const existing = this.inflight.get(key);
    if (existing) {
      this.coalescedCount++;
      return { promise: existing as Promise<T>, coalesced: true };
    }
    const promise = factory().finally(() => {
      // Only clear while this execution is still the registered one.
      if (this.inflight.get(key) === promise) this.inflight.delete(key);
    });
    this.inflight.set(key, promise);
    return { promise, coalesced: false };
  }

  get inflightCount(): number {
    return this.inflight.size;
  }

  stats(): { coalesced: number; inflight: number } {
    return { coalesced: this.coalescedCount, inflight: this.inflight.size };
  }
}
