import { describe, expect, it, vi } from "vitest";
import { Coalescer } from "../src/gateway/coalescer";
import { hashKey, LruTtlCache } from "../src/gateway/llm-cache";

describe("LruTtlCache", () => {
  it("expires entries by TTL and serves stale copies via getStale", () => {
    const cache = new LruTtlCache("test", 10);
    cache.set("k", { answer: 1 }, 20);
    expect(cache.get("k")).not.toBeNull();
    // Still reachable as a stale copy after expiry.
    const expiredAt = Date.now() + 30;
    vi.spyOn(Date, "now").mockReturnValue(expiredAt);
    expect(cache.get("k")).toBeNull();
    const stale = cache.getStale<{ answer: number }>("k");
    expect(stale).not.toBeNull();
    expect(stale!.value.answer).toBe(1);
    vi.restoreAllMocks();
  });

  it("evicts the least recently used entry beyond maxEntries", () => {
    const cache = new LruTtlCache("lru", 2);
    cache.set("a", 1, 60_000);
    cache.set("b", 2, 60_000);
    cache.get("a"); // touch a → b becomes LRU
    cache.set("c", 3, 60_000);
    expect(cache.size).toBe(2);
    expect(cache.get("a")).not.toBeNull();
    expect(cache.get("b")).toBeNull();
    expect(cache.get("c")).not.toBeNull();
    expect(cache.stats().evictions).toBe(1);
  });

  it("clears all entries and ignores non-positive TTLs", () => {
    const cache = new LruTtlCache("t", 5);
    cache.set("x", 1, 0);
    expect(cache.size).toBe(0);
    cache.set("x", 1, 60_000);
    cache.clear();
    expect(cache.get("x")).toBeNull();
  });
});

describe("Coalescer", () => {
  it("shares one execution between identical in-flight requests", async () => {
    const coalescer = new Coalescer();
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const factory = async () => {
      calls++;
      await gate;
      return "result";
    };
    const first = coalescer.run("key", factory);
    const second = coalescer.run("key", factory);
    expect(first.coalesced).toBe(false);
    expect(second.coalesced).toBe(true);
    release();
    await expect(first.promise).resolves.toBe("result");
    await expect(second.promise).resolves.toBe("result");
    expect(calls).toBe(1);
    expect(coalescer.stats().coalesced).toBe(1);
    expect(coalescer.inflightCount).toBe(0);
  });

  it("propagates the error to all waiters and clears the key", async () => {
    const coalescer = new Coalescer();
    const failing = async () => {
      throw new Error("boom");
    };
    const first = coalescer.run("err", failing);
    const second = coalescer.run("err", failing);
    await expect(first.promise).rejects.toThrow("boom");
    await expect(second.promise).rejects.toThrow("boom");
    expect(coalescer.inflightCount).toBe(0);
    const retry = coalescer.run("err", async () => "fresh");
    expect(retry.coalesced).toBe(false);
    await expect(retry.promise).resolves.toBe("fresh");
  });
});

describe("hashKey", () => {
  it("is stable for identical parts and differs on any change", () => {
    expect(hashKey("a", "b", "c")).toBe(hashKey("a", "b", "c"));
    expect(hashKey("a", "b", "c")).not.toBe(hashKey("a", "b", "d"));
    expect(hashKey("ab", "c")).not.toBe(hashKey("a", "bc"));
    expect(hashKey("x")).toMatch(/^[0-9a-f]{64}$/);
  });
});
