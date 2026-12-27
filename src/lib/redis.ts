import { createClient } from "redis";
import { config } from "../config.js";
import { logError } from "./log.js";

/**
 * The one shared Redis connection, used ONLY when REDIS_URL is set (then the catalog cache and the rate limiters live in
 * Redis, shared by every API instance). Without REDIS_URL `getRedis()` is undefined and the app works as before, in memory.
 *
 * Redis is an accelerator, never a dependency: `disableOfflineQueue` makes a command fail at once while Redis is
 * unreachable (instead of waiting for it and hanging the request), and every caller treats a failure as "no cache" /
 * "do not limit". The client reconnects by itself.
 */
export type RedisClient = ReturnType<typeof createRedisClient>;

export const createRedisClient = (url: string) =>
  createClient({
    url,
    disableOfflineQueue: true,
    socket: { connectTimeout: 3_000, reconnectStrategy: (retries) => Math.min(retries * 200, 5_000) },
  });

let client: RedisClient | undefined;
let firstAttempt: Promise<void> = Promise.resolve();
let lastReport = 0;

/** A Redis outage must not flood the log (every request would report it): at most one line every 30 s. */
export function reportRedisProblem(e: unknown) {
  if (Date.now() - lastReport < 30_000) return;
  lastReport = Date.now();
  logError("redis unavailable (continuing without it)", e);
}

/** Lazily connects on first use. */
export function getRedis(): RedisClient | undefined {
  if (!config.REDIS_URL) return undefined;
  if (!client) {
    client = createRedisClient(config.REDIS_URL);
    client.on("error", reportRedisProblem);
    // settles when the first connection attempt has succeeded OR failed (never rejects, never waits for ever)
    const c = client;
    firstAttempt = new Promise<void>((resolve) => {
      c.once("ready", () => resolve());
      c.once("error", () => resolve());
      setTimeout(resolve, 4_000).unref();
    });
    client.connect().catch(reportRedisProblem);
  }
  return client;
}

/**
 * Resolves once the first connection attempt is over. Code that runs at start-up (the rate limiters upload their Lua
 * scripts while the app is being assembled) awaits it, so it does not hit a client that is still connecting. After that
 * it is already resolved, so a LATER outage costs nothing: commands just fail fast.
 */
export const redisFirstAttempt = () => firstAttempt;

export async function closeRedis() {
  const c = client;
  client = undefined;
  if (c?.isOpen) await c.quit().catch(() => c.destroy());
}
