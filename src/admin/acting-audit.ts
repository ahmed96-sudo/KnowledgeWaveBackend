import type { RequestHandler } from "express";
import { getUserData } from "../learning/user-data.js";
import { prisma } from "../lib/prisma.js";
import { auditCtx, recordChange } from "./audit.js";
import { sameValue } from "./canonical.js";
import { logError } from "../lib/log.js";

/**
 * While a real admin is acting as a learner, what they do to that learner's record is written to the audit log as an
 * `update` of `users[<learner>]` with the whole record before and after (BACKEND_SPEC §8.1), so it can be reverted.
 * Put it in front of the handler of an endpoint that changes the record (not for progress saves, note deletes,
 * notification reads or settings: those are too noisy / not worth reverting). For everybody else it does nothing.
 *
 * The response is held back (`res.end`) until the entry is written, so a client that reads the audit log right after
 * its request always sees the entry. A request that failed or changed nothing writes no entry.
 */
export const auditWhenActing =
  (what: string): RequestHandler =>
  async (req, res, next) => {
    const a = req.auth;
    const ctx = auditCtx(req);
    if (!a?.acting || !ctx) return next();
    const learner = a.effectiveUser;
    const before = await getUserData(prisma, learner.id);

    const end = res.end.bind(res) as (...args: unknown[]) => typeof res;
    res.end = ((...args: unknown[]) => {
      const record = async () => {
        if (res.statusCode >= 400) return;
        const after = await getUserData(prisma, learner.id);
        if (sameValue(before, after)) return;
        await recordChange(prisma, ctx, { table: "users", key: learner.id, action: "update", entity: "learner data", summary: `${what} (as ${learner.name})` }, before, after);
      };
      record().catch((e) => logError("could not write the audit entry", e, req.id)).finally(() => end(...args));
      return res;
    }) as typeof res.end;
    next();
  };
