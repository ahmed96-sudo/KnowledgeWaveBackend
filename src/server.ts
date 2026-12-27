import { createApp } from "./app.js";
import { config } from "./config.js";
import { log, logError } from "./lib/log.js";
import { prisma } from "./lib/prisma.js";
import { purgeExpired } from "./lib/purge.js";
import { closeRedis } from "./lib/redis.js";

const server = createApp().listen(config.PORT, () => {
  log("info", { message: `KnowledgeWave API listening on http://localhost:${config.PORT}/api`, env: config.NODE_ENV });
});
server.requestTimeout = 30 * 60_000; // a 500 MB video upload on a slow connection takes longer than Node's default 5 minutes

// Hourly cleanup of expired rows (and once at startup)
const purge = () => purgeExpired().catch((e) => logError("purge failed", e));
setInterval(purge, 3_600_000).unref();
void purge();

// `docker stop` / a deploy sends SIGTERM: stop taking new requests, let running ones (an upload!) finish, then leave.
let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  log("info", { message: `${signal} received, shutting down` });
  setTimeout(() => process.exit(1), 25_000).unref(); // do not wait for ever
  server.close(async () => {
    await prisma.$disconnect().catch(() => {});
    await closeRedis();
    process.exit(0);
  });
  server.closeIdleConnections();
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
