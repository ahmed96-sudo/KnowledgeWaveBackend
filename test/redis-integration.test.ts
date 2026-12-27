// Runs against a REAL Redis, only when TEST_REDIS_URL is set (e.g. redis://localhost:6379 after `docker compose up -d redis`);
// otherwise every test here is skipped. Keys live under a random prefix and are removed afterwards.
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createCache, type CacheRedis } from "../src/lib/cache.js";
import { createRedisClient, type RedisClient } from "../src/lib/redis.js";
import { createLimiter, redisLimiterStore, type LimiterRedis } from "../src/middleware/rate-limit.js";
import { sleep } from "./helpers/users.js";

const url = process.env.TEST_REDIS_URL;
const run = randomUUID().slice(0, 8);
const clients: RedisClient[] = [];

async function connect() {
  const c = createRedisClient(url!);
  c.on("error", () => {});
  await c.connect();
  clients.push(c);
  return c;
}
const asCache = (c: RedisClient) => c as unknown as CacheRedis;

describe.skipIf(!url)("Redis (real server)", () => {
  let admin: RedisClient;
  beforeAll(async () => {
    admin = await connect();
  });
  afterAll(async () => {
    for await (const keys of admin.scanIterator({ MATCH: `*${run}*`, COUNT: 200 })) if (keys.length) await admin.unlink(keys);
    await Promise.all(clients.map((c) => c.quit()));
  });

  it("cache: a second 'process' (another connection) is served from Redis; JSON round trip", async () => {
    const [c1, c2] = [await connect(), await connect()];
    const a = createCache({ ttlMs: 30_000, prefix: `t:${run}:cache:`, redis: () => asCache(c1) });
    const b = createCache({ ttlMs: 30_000, prefix: `t:${run}:cache:`, redis: () => asCache(c2) });
    const load = vi.fn(async () => ({ items: [{ slug: "x", price: 9.99 }], total: 1 }));
    await a.get("courses", load);
    expect(await b.get("courses", load)).toEqual({ items: [{ slug: "x", price: 9.99 }], total: 1 });
    expect(load).toHaveBeenCalledTimes(1);
    expect(await admin.pTTL(`t:${run}:cache:courses`)).toBeGreaterThan(20_000); // really stored with a TTL
  });

  it("cache: entries expire by themselves", async () => {
    const c = await connect();
    const cache = createCache({ ttlMs: 150, prefix: `t:${run}:ttl:`, redis: () => asCache(c) });
    const load = vi.fn(async () => "v");
    await cache.get("k", load);
    await cache.get("k", load);
    expect(load).toHaveBeenCalledTimes(1);
    await sleep(300);
    await cache.get("k", load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("cache: clear() drops this prefix (SCAN + UNLINK, also with many keys) and leaves other keys alone", async () => {
    const c = await connect();
    const cache = createCache({ ttlMs: 30_000, prefix: `t:${run}:clear:`, redis: () => asCache(c) });
    await c.set(`t:${run}:other`, "keep");
    for (let i = 0; i < 450; i++) await cache.get(`k${i}`, async () => i);
    expect((await admin.keys(`t:${run}:clear:*`)).length).toBe(450);
    await cache.clear();
    expect(await admin.keys(`t:${run}:clear:*`)).toEqual([]);
    expect(await admin.get(`t:${run}:other`)).toBe("keep");
  });

  it("limiter: the count is shared by two app instances (two connections), and each name counts on its own", async () => {
    const mk = async (name: string) => {
      const c = await connect();
      const a = express();
      a.set("trust proxy", 1); // one proxy hop: honours X-Forwarded-For without the permissive-setting warning
      a.get("/x", createLimiter({ windowMs: 60_000, limit: 2, skipInTest: false, store: redisLimiterStore(c as unknown as LimiterRedis, `${run}-${name}`) }), (_q, r) => void r.json({ ok: true }));
      a.use((e: { status?: number }, _q: express.Request, r: express.Response, _n: express.NextFunction) => void r.status(e.status ?? 500).json({}));
      return a;
    };
    const [one, two, other] = [await mk("shared"), await mk("shared"), await mk("different")];
    const hit = (a: express.Express) => request(a).get("/x").set("X-Forwarded-For", "203.0.113.7");
    expect((await hit(one)).status).toBe(200);
    expect((await hit(two)).status).toBe(200);
    expect((await hit(one)).status).toBe(429); // the third request overall, whichever instance
    expect((await hit(two)).status).toBe(429);
    expect((await hit(other)).status).toBe(200); // another limiter name: its own counter
  });

  it("limiter: counters expire with the window", async () => {
    const c = await connect();
    const a = express();
    a.set("trust proxy", 1); // one proxy hop: honours X-Forwarded-For without the permissive-setting warning
    a.get("/x", createLimiter({ windowMs: 400, limit: 1, skipInTest: false, store: redisLimiterStore(c as unknown as LimiterRedis, `${run}-window`) }), (_q, r) => void r.json({ ok: true }));
    a.use((e: { status?: number }, _q: express.Request, r: express.Response, _n: express.NextFunction) => void r.status(e.status ?? 500).json({}));
    const hit = () => request(a).get("/x").set("X-Forwarded-For", "203.0.113.8");
    expect((await hit()).status).toBe(200);
    expect((await hit()).status).toBe(429);
    await sleep(600);
    expect((await hit()).status).toBe(200);
  });
});
