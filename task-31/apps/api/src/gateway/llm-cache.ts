/**
 * Bounded in-memory LRU cache with per-entry TTL (task 4, section 4).
 *
 * Sizing: entries hold JSON payloads (a few KB each); AI_CACHE_MAX_ENTRIES
 * (default 200) keeps the worst-case footprint at a few MB — safe for the
 * 2 GB VPS where the API container already runs several Node processes.
 */
import { createHash } from "node:crypto";

export interface CacheEntryMeta {
  /** ISO-8601 of when the payload was originally produced. */
  createdAt: string;
  /** Free-form routing/cache metadata (never contains user content). */
  meta?: Record<string, unknown>;
}

interface Entry {
  value: unknown;
  meta: CacheEntryMeta;
  expiresAt: number;
  /** LRU recency stamp (monotonic counter). */
  stamp: number;
}

export class LruTtlCache {
  private readonly map = new Map<string, Entry>();
  private stamp = 0;
  private hits = 0;
  private misses = 0;
  private evictions = 0;

  constructor(
    readonly name: string,
    private readonly maxEntries: number,
  ) {
    if (maxEntries < 1) throw new Error(`LruTtlCache(${name}): maxEntries must be >= 1`);
  }

  get<T>(key: string): { value: T; meta: CacheEntryMeta } | null {
    const entry = this.map.get(key);
    const now = Date.now();
    if (!entry || entry.expiresAt <= now) {
      // NOTE: an expired entry is intentionally KEPT here so that getStale()
      // can still serve it for graceful degradation; it is overwritten by the
      // next set() or evicted by the LRU bound.
      this.misses++;
      return null;
    }
    // Refresh LRU recency.
    entry.stamp = ++this.stamp;
    this.map.delete(key);
    this.map.set(key, entry);
    this.hits++;
    return { value: entry.value as T, meta: entry.meta };
  }

  /**
   * Returns an EXPIRED entry without counting a miss (graceful degradation:
   * a stale cached answer is better than a hard failure). Does not refresh
   * the TTL. Returns null when no entry ever existed.
   */
  getStale<T>(key: string): { value: T; meta: CacheEntryMeta } | null {
    const entry = this.map.get(key);
    if (!entry) return null;
    return { value: entry.value as T, meta: entry.meta };
  }

  set(key: string, value: unknown, ttlMs: number, meta?: CacheEntryMeta): void {
    if (ttlMs <= 0) return;
    // Hard TTL bound: 24h max, protects against config mistakes.
    const ttl = Math.min(ttlMs, 86_400_000);
    while (this.map.size >= this.maxEntries) {
      // Evict the least recently used entry.
      const oldestKey = this.map.keys().next().value as string | undefined;
      if (oldestKey === undefined) break;
      this.map.delete(oldestKey);
      this.evictions++;
    }
    this.map.set(key, {
      value,
      meta: meta ?? { createdAt: new Date().toISOString() },
      expiresAt: Date.now() + ttl,
      stamp: ++this.stamp,
    });
  }

  /** Drops every entry (used by the internal cache-clear endpoint). */
  clear(): void {
    this.map.clear();
  }

  get size(): number {
    return this.map.size;
  }

  stats(): { name: string; size: number; hits: number; misses: number; evictions: number } {
    return {
      name: this.name,
      size: this.map.size,
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
    };
  }
}

/** Stable SHA-256 hex hash used for cache keys. */
export function hashKey(...parts: string[]): string {
  return createHash("sha256").update(parts.join("\u0000")).digest("hex");
}
