import type { Request, RequestHandler, Response } from "express";
import { Prisma } from "../generated/prisma/client.js";
import { ApiError } from "../lib/errors.js";
import { sha256 } from "../lib/hash.js";
import { prisma, type Tx } from "../lib/prisma.js";
import { auth } from "../middleware/auth.js";
import { errorBody } from "../middleware/error.js";

/** How long a finished request is remembered (spec §2.6), and when an unfinished one counts as abandoned (a crash). */
export const KEY_TTL_MS = 24 * 3_600_000;
export const STALE_IN_PROGRESS_MS = 2 * 60_000;

/** JSON with object keys sorted recursively, so the same body always gives the same hash. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export const requestHash = (method: string, path: string, body: unknown) => sha256(`${method} ${path} ${canonicalJson(body ?? null)}`);

export type Outcome = { status: number; body?: unknown };

type Acquired = { replay?: undefined } | { replay: { status: number; body: unknown } };

/** Claims (userId, key). Unique insert: of two simultaneous requests only one gets it. */
async function acquire(userId: string, key: string, method: string, path: string, hash: string): Promise<Acquired> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const created = await prisma.idempotencyKey.createMany({
      data: [{ userId, key, method, path, requestHash: hash, status: "in_progress", expiresAt: new Date(Date.now() + KEY_TTL_MS) }],
      skipDuplicates: true,
    });
    if (created.count === 1) return {};

    const row = await prisma.idempotencyKey.findUnique({ where: { userId_key: { userId, key } } });
    if (!row) continue; // purged between the two statements
    const now = Date.now();
    const expired = row.expiresAt.getTime() <= now;
    const abandoned = row.status === "in_progress" && now - row.createdAt.getTime() > STALE_IN_PROGRESS_MS;
    if (expired || abandoned) {
      await prisma.idempotencyKey.deleteMany({ where: { userId, key, createdAt: row.createdAt } });
      continue; // claim it afresh
    }
    if (row.method !== method || row.path !== path || row.requestHash !== hash) throw new ApiError("idempotencyKeyReuse", "This Idempotency-Key was used for a different request");
    if (row.status === "in_progress") throw new ApiError("requestInProgress", "A request with this Idempotency-Key is still being processed");
    return { replay: { status: row.responseStatus ?? 200, body: row.responseBody } };
  }
  throw new ApiError("requestInProgress", "Could not claim this Idempotency-Key, retry shortly");
}

const send = (res: Response, { status, body }: Outcome) => (body === undefined || body === null ? void res.status(status).end() : void res.status(status).json(body));

/**
 * Makes a request that creates something (or moves money) safe to repeat (BACKEND_SPEC §2.6). The client sends the same
 * `Idempotency-Key` for the same intention:
 *  - first time: `work` runs and its outcome is stored IN THE SAME TRANSACTION as its changes, so a crash can never
 *    leave a charge without its stored result;
 *  - same key + same request again: the stored outcome is replayed (header `Idempotent-Replay: true`), `work` does not run;
 *  - same key + a different request: 422 idempotencyKeyReuse; still running: 409 requestInProgress.
 * Business failures (4xx) are stored too (a retry gets the same answer); unexpected errors (5xx) are not, so a retry can run.
 * `work` receives the transaction to write with (all its writes must use it), or undefined when the client sent no key.
 */
export const idempotent =
  (opts: { required?: boolean }, work: (req: Request, tx: Tx | undefined) => Promise<Outcome>): RequestHandler =>
  async (req, res) => {
    const key = req.get("idempotency-key");
    if (!key) {
      if (opts.required) throw new ApiError("validation", "The Idempotency-Key header is required", [{ path: "Idempotency-Key", message: "required" }]);
      return send(res, await work(req, undefined));
    }
    if (!/^[\w.:-]{8,128}$/.test(key)) throw new ApiError("validation", "Invalid Idempotency-Key", [{ path: "Idempotency-Key", message: "invalid" }]);

    const userId = auth(req).effectiveUser.id;
    const path = req.originalUrl.split("?")[0]!;
    const claim = await acquire(userId, key, req.method, path, requestHash(req.method, path, req.body));
    if (claim.replay) {
      res.set("Idempotent-Replay", "true");
      return send(res, claim.replay);
    }

    try {
      const outcome = await prisma.$transaction(
        async (tx) => {
          const out = await work(req, tx);
          await tx.idempotencyKey.update({
            where: { userId_key: { userId, key } },
            data: { status: "completed", responseStatus: out.status, responseBody: out.body === undefined ? Prisma.DbNull : (out.body as Prisma.InputJsonValue) },
          });
          return out;
        },
        { timeout: 30_000 },
      );
      send(res, outcome);
    } catch (e) {
      if (e instanceof ApiError && e.status < 500) {
        // a processed business failure (declined card, not found...): remember it too
        await prisma.idempotencyKey.update({
          where: { userId_key: { userId, key } },
          data: { status: "completed", responseStatus: e.status, responseBody: errorBody(e) as Prisma.InputJsonValue },
        });
      } else {
        await prisma.idempotencyKey.deleteMany({ where: { userId, key } }); // transient failure: let a retry run
      }
      throw e;
    }
  };
