import { getRedis } from "./redis.js";
import { reportRedisProblem } from "./redis.js";

/** The few Redis commands the cache needs (node-redis satisfies this; tests pass a fake). */
export type CacheRedis = {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, options: { expiration: { type: "PX"; value: number } }): Promise<unknown>;
  scanIterator(options: { MATCH: string; COUNT: number }): AsyncIterable<string[]>;
  unlink(keys: string[]): Promise<unknown>;
};

/**
 * TTL cache for responses that do not depend on who is asking. Two backends behind the same API:
 *  - Redis, when REDIS_URL is set: shared by every API instance, entries expire by themselves (`SET … PX`), `clear()`
 *    deletes this cache's keys (`SCAN` + `UNLINK`, never `FLUSHDB`: other data in the same Redis is untouched). If Redis
 *    fails the cache is skipped and the data is loaded from the source, so Redis can never take the API down.
 *  - in memory otherwise.
 * Known limit (memory): per process, no LRU: when it reaches `max` entries it is cleared.
 * Values must be JSON-serialisable (they are stored as JSON in Redis; a hit is a parsed copy, not the same object).
 * Known race: a request that loaded data before a write and stores it after the `clear()` keeps old data for up to `ttlMs`.
 */
export function createCache({
  ttlMs,
  max = 500,
  enabled = true,
  prefix = "kw:cache:",
  redis = () => getRedis() as unknown as CacheRedis | undefined,
}: {
  ttlMs: number;
  max?: number;
  enabled?: boolean;
  /** Redis key prefix: one per cache, so `clear()` only touches its own keys. */
  prefix?: string;
  /** Resolves the Redis client (undefined = use memory). Tests inject a fake or a dedicated connection. */
  redis?: () => CacheRedis | undefined;
}) {
  const store = new Map<string, { expires: number; value: unknown }>();

  async function viaRedis<T>(r: CacheRedis, key: string, load: () => Promise<T>): Promise<T> {
    const k = prefix + key;
    try {
      const raw = await r.get(k);
      if (raw !== null) {
        cache.hits++;
        return JSON.parse(raw) as T;
      }
    } catch (e) {
      reportRedisProblem(e); // Redis down or a corrupt entry: treat as a miss
    }
    cache.misses++;
    const value = await load();
    if (value !== undefined) {
      try {
        await r.set(k, JSON.stringify(value), { expiration: { type: "PX", value: ttlMs } });
      } catch (e) {
        reportRedisProblem(e);
      }
    }
    return value;
  }

  const cache = {
    enabled,
    hits: 0,
    misses: 0,
    async get<T>(key: string, load: () => Promise<T>): Promise<T> {
      if (!cache.enabled) return load();
      const r = redis();
      if (r) return viaRedis(r, key, load);
      const hit = store.get(key);
      if (hit && hit.expires > Date.now()) {
        cache.hits++;
        return hit.value as T;
      }
      cache.misses++;
      const value = await load();
      if (store.size >= max) store.clear();
      store.set(key, { expires: Date.now() + ttlMs, value });
      return value;
    },
    /** Drops every entry. Awaiting it makes sure Redis is clean too; a Redis failure is logged, not thrown. */
    async clear(): Promise<void> {
      store.clear();
      const r = redis();
      if (!r) return;
      try {
        for await (const keys of r.scanIterator({ MATCH: `${prefix}*`, COUNT: 200 })) {
          if (keys.length) await r.unlink(keys);
        }
      } catch (e) {
        reportRedisProblem(e);
      }
    },
    get size() {
      return store.size;
    },
  };
  return cache;
}
