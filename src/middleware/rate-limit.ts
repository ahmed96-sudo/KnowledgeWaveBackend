import type { Request } from "express";
import { rateLimit, type Store } from "express-rate-limit";
import { RedisStore } from "rate-limit-redis";
import { config } from "../config.js";
import { ApiError } from "../lib/errors.js";
import { getRedis, redisFirstAttempt } from "../lib/redis.js";

/** The one Redis command the limiter store needs (node-redis satisfies this; tests pass a fake). */
export type LimiterRedis = { sendCommand(args: string[]): Promise<unknown> };

/** Counters in Redis, one key prefix per limiter (`name`), so the login limit and the contact limit never share a counter. */
export const redisLimiterStore = (client: LimiterRedis, name: string, ready: Promise<void> = Promise.resolve()): Store =>
  new RedisStore({
    // `ready`: at start-up the store uploads its Lua scripts at once, possibly before the connection exists
    sendCommand: async (...args: string[]) => {
      await ready;
      return (await client.sendCommand(args)) as never;
    },
    prefix: `kw:rl:${name}:`,
  });

/**
 * Limiter returning our standard error (`tooManyRequests`, 429). By default it counts per IP; pass `key` to count per
 * something else (e.g. the target email, or a constant for a global cap across all IPs).
 * Counters live in memory (per process, reset on restart) unless REDIS_URL is set: then they live in Redis, shared by
 * every API instance and surviving restarts. `name` identifies the limiter in Redis and is required then.
 * If Redis fails, requests are let through (`passOnStoreError`): an outage must not lock everybody out.
 * Behind a reverse proxy also set TRUST_PROXY, or every user shares one bucket.
 * Disabled under NODE_ENV=test unless `skipInTest: false`.
 */
export const createLimiter = ({
  windowMs, limit, key, name, store, skipInTest = true,
}: { windowMs: number; limit: number; key?: (req: Request) => string; name?: string; /** tests: use this store instead of the configured one */ store?: Store; skipInTest?: boolean }) => {
  const redis = getRedis();
  if (!store && redis && !name) throw new Error("createLimiter: `name` is required when REDIS_URL is set");
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: true,
    legacyHeaders: false,
    ...(key ? { keyGenerator: (req: Request) => key(req) } : {}),
    ...(store ? { store } : redis ? { store: redisLimiterStore(redis as unknown as LimiterRedis, name!, redisFirstAttempt()) } : {}),
    passOnStoreError: true,
    skip: () => config.isTest && skipInTest,
    handler: (_req, _res, next) => next(new ApiError("tooManyRequests", "Too many requests, please try again later")),
  });
};
