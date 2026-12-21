import { randomUUID } from "node:crypto";
import type { RequestHandler } from "express";
import { log } from "../lib/log.js";

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /** Correlates the response header, the access-log line and any error log of one request. */
      id: string;
    }
  }
}

/** A caller-supplied id is only trusted when it looks like one (no log injection, no huge values). */
const SAFE_ID = /^[\w.:-]{8,64}$/;

/**
 * Gives every request an id (`X-Request-Id`, taken from the caller when sane so a proxy's id carries through) and writes
 * ONE log line when the response is finished: method, path WITHOUT the query string, status, duration, user id.
 * It never logs bodies, headers, cookies or query strings (they can hold passwords, tokens, card numbers).
 */
export const requestLog: RequestHandler = (req, res, next) => {
  const incoming = req.get("x-request-id");
  req.id = incoming && SAFE_ID.test(incoming) ? incoming : randomUUID();
  res.setHeader("X-Request-Id", req.id);
  const started = process.hrtime.bigint();
  res.on("finish", () => {
    log("info", {
      id: req.id,
      method: req.method,
      path: req.originalUrl.split("?")[0],
      status: res.statusCode,
      ms: Math.round(Number(process.hrtime.bigint() - started) / 1e5) / 10,
      ...(req.auth ? { user: req.auth.realUser.id, ...(req.auth.acting ? { actingAs: req.auth.effectiveUser.id } : {}) } : {}),
    });
  });
  next();
};
