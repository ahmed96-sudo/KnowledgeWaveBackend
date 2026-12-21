import type { Request } from "express";
import { rateLimit } from "express-rate-limit";
import { config } from "../config.js";
import { ApiError } from "../lib/errors.js";

/**
 * Limiter returning our standard error (`tooManyRequests`, 429). By default it counts per IP; pass `key` to count per
 * something else (e.g. the target email, or a constant for a global cap across all IPs).
 * ponytail: in-memory counters, per process and reset on restart. Use a shared store (Redis/Postgres) if you run
 * several instances. Behind a reverse proxy also set TRUST_PROXY, or every user shares one bucket.
 * Disabled under NODE_ENV=test unless `skipInTest: false`.
 */
export const createLimiter = ({ windowMs, limit, key, skipInTest = true }: { windowMs: number; limit: number; key?: (req: Request) => string; skipInTest?: boolean }) =>
  rateLimit({
    windowMs,
    limit,
    standardHeaders: true,
    legacyHeaders: false,
    ...(key ? { keyGenerator: (req: Request) => key(req) } : {}),
    skip: () => config.isTest && skipInTest,
    handler: (_req, _res, next) => next(new ApiError("tooManyRequests", "Too many requests, please try again later")),
  });
