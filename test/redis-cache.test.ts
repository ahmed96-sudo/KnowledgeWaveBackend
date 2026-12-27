// No Redis needed: a fake client stands in. The same behaviours run against a REAL Redis in test/redis-integration.test.ts
// (only when TEST_REDIS_URL is set).
import express from "express";
import request from "supertest";
import { RedisStore } from "rate-limit-redis";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createCache, type CacheRedis } from "../src/lib/cache.js";
import { logger } from "../src/lib/log.js";
import { createLimiter, redisLimiterStore } from "../src/middleware/rate-limit.js";

/** The few commands the cache uses, over a Map. `ttl` records the PX each key was stored with. */
function fakeRedis() {
  const data = new Map<string, string>();
  const ttl = new Map<string, number>();
  const calls: string[] = [];
  const fake: CacheRedis & { data: Map<string, string>; ttl: Map<string, number>; calls: string[]; fail: boolean } = {
    data, ttl, calls, fail: false,
    async get(k) { calls.push(`get ${k}`); if (fake.fail) throw new Error("ECONNREFUSED"); return data.get(k) ?? null; },
    async set(k, v, o) { calls.push(`set ${k}`); if (fake.fail) throw new Error("ECONNREFUSED"); data.set(k, v); ttl.set(k, o.expiration.value); return "OK"; },
    async *scanIterator({ MATCH }) {
      if (fake.fail) throw new Error("ECONNREFUSED");
      const prefix = MATCH.slice(0, -1);
      const keys = [...data.keys()].filter((k) => k.startsWith(prefix));
      for (let i = 0; i < keys.length; i += 2) yield keys.slice(i, i + 2); // small batches, like SCAN
    },
    async unlink(keys) { for (const k of keys) { data.delete(k); ttl.delete(k); } return keys.length; },
  };
  return fake;
}

const logs: string[] = [];
const original = logger.sink;
beforeEach(() => {
  logs.length = 0;
  logger.sink = (_l, line) => void logs.push(line);
  return () => void (logger.sink = original);
});

describe("cache on Redis", () => {
  it("stores JSON under the prefix with the TTL, and answers the second call from Redis without loading", async () => {
    const r = fakeRedis();
    const cache = createCache({ ttlMs: 60_000, prefix: "t:", redis: () => r });
    const load = vi.fn(async () => ({ a: [1, 2], b: "x" }));
    expect(await cache.get("k", load)).toEqual({ a: [1, 2], b: "x" });
    expect(await cache.get("k", load)).toEqual({ a: [1, 2], b: "x" });
    expect(load).toHaveBeenCalledTimes(1);
    expect(r.data.get("t:k")).toBe('{"a":[1,2],"b":"x"}');
    expect(r.ttl.get("t:k")).toBe(60_000);
    expect([cache.hits, cache.misses]).toEqual([1, 1]);
  });

  it("two cache instances on the same Redis share entries (two API processes)", async () => {
    const r = fakeRedis();
    const a = createCache({ ttlMs: 60_000, prefix: "t:", redis: () => r });
    const b = createCache({ ttlMs: 60_000, prefix: "t:", redis: () => r });
    const load = vi.fn(async () => 42);
    await a.get("k", load);
    expect(await b.get("k", load)).toBe(42);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("clear() removes this cache's keys only, and a cleared entry is loaded again", async () => {
    const r = fakeRedis();
    r.data.set("other:keep", "1");
    const cache = createCache({ ttlMs: 60_000, prefix: "t:", redis: () => r });
    for (const k of ["a", "b", "c", "d", "e"]) await cache.get(k, async () => k);
    expect([...r.data.keys()].filter((k) => k.startsWith("t:"))).toHaveLength(5);
    await cache.clear();
    expect([...r.data.keys()]).toEqual(["other:keep"]);
    const load = vi.fn(async () => "fresh");
    expect(await cache.get("a", load)).toBe("fresh");
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("does not cache undefined, and a disabled cache never touches Redis", async () => {
    const r = fakeRedis();
    await createCache({ ttlMs: 1000, redis: () => r }).get("u", async () => undefined);
    expect(r.calls.filter((c) => c.startsWith("set"))).toEqual([]);
    const off = createCache({ ttlMs: 1000, enabled: false, redis: () => r });
    r.calls.length = 0;
    expect(await off.get("k", async () => 1)).toBe(1);
    expect(r.calls).toEqual([]);
  });

  it("a corrupt entry is treated as a miss and replaced", async () => {
    const r = fakeRedis();
    r.data.set("t:k", "{not json");
    const cache = createCache({ ttlMs: 1000, prefix: "t:", redis: () => r });
    expect(await cache.get("k", async () => "ok")).toBe("ok");
    expect(r.data.get("t:k")).toBe('"ok"');
  });

  it("Redis down: every call still answers from the source (get, set and clear fail), and the problem is logged once", async () => {
    const r = fakeRedis();
    r.fail = true;
    const cache = createCache({ ttlMs: 1000, prefix: "t:", redis: () => r });
    const load = vi.fn(async () => "from-db");
    expect(await cache.get("k", load)).toBe("from-db");
    expect(await cache.get("k", load)).toBe("from-db");
    expect(load).toHaveBeenCalledTimes(2); // nothing could be cached
    await expect(cache.clear()).resolves.toBeUndefined();
    expect(logs.filter((l) => l.includes("redis unavailable")).length).toBeLessThanOrEqual(1); // throttled (may be 0 if another test logged within 30 s)
  });

  it("without a Redis client it is the in-memory cache as before", async () => {
    const cache = createCache({ ttlMs: 60_000, redis: () => undefined });
    const load = vi.fn(async () => 1);
    await cache.get("k", load);
    await cache.get("k", load);
    expect([load.mock.calls.length, cache.size]).toEqual([1, 1]);
    await cache.clear();
    expect(cache.size).toBe(0);
  });
});

describe("rate limiter on Redis", () => {
  const appWith = (limiter: express.RequestHandler) => {
    const a = express();
    a.get("/x", limiter, (_req, res) => void res.json({ ok: true }));
    a.use((err: { status?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => void res.status(err.status ?? 500).json({ error: "e" }));
    return a;
  };

  it("lets requests through when the Redis store fails (an outage must not lock everybody out)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {}); // express-rate-limit prints every store error: expected here
    const broken = new RedisStore({ sendCommand: async () => { throw new Error("ECONNREFUSED"); } });
    const a = appWith(createLimiter({ windowMs: 60_000, limit: 1, skipInTest: false, store: broken }));
    for (let i = 0; i < 3; i++) expect((await request(a).get("/x")).status).toBe(200);
    vi.mocked(console.error).mockRestore();
  });

  it("each limiter name gets its own key prefix", async () => {
    const sent: string[][] = [];
    const client = { sendCommand: async (args: string[]) => { sent.push(args); return args[0] === "SCRIPT" ? "sha" : [1, 60_000]; } };
    for (const name of ["login", "contact-ip"]) {
      const a = appWith(createLimiter({ windowMs: 60_000, limit: 5, skipInTest: false, store: redisLimiterStore(client, name) }));
      await request(a).get("/x");
    }
    const keys = sent.filter((c) => c[0] === "EVALSHA").map((c) => c[3]!);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toMatch(/^kw:rl:login:/);
    expect(keys[1]).toMatch(/^kw:rl:contact-ip:/);
  });
});
