import type { Request } from "express";
import { getUserData } from "../learning/user-data.js";
import { prisma, type Tx } from "../lib/prisma.js";
import { auditCtx, recordChange } from "./audit.js";
import { sameValue } from "./canonical.js";
import { lockLearner } from "./learner.js";

/**
 * While a real admin is acting as a learner, what they do to that learner's record is written to the audit log as an
 * `update` of `users[<learner>]` with the whole record before and after (BACKEND_SPEC §8.1), so it can be reverted.
 *
 * Wrap the service call of every endpoint that changes the record (enrol, complete a lesson, note, wishlist, review,
 * quiz, order, profile; not progress saves, note deletes, notification reads or settings). When an admin is acting,
 * the action AND its audit entry run in ONE transaction behind the learner's lock: both are saved or neither is, and
 * no concurrent action of the learner can leak into the before/after. A request that changes nothing writes no entry.
 * For everybody else this just calls `fn(outer)`.
 *
 * `outer` is the idempotency transaction when the endpoint honours `Idempotency-Key` (the audit then also commits or
 * rolls back together with the stored response). `fn` must do all its writes with the `tx` it is given.
 */
export async function withActingAudit<T>(req: Request, what: string, outer: Tx | undefined, fn: (tx: Tx | undefined) => Promise<T>): Promise<T> {
  const a = req.auth;
  const ctx = auditCtx(req);
  if (!a?.acting || !ctx) return fn(outer);
  const learner = a.effectiveUser;

  const run = async (tx: Tx) => {
    await lockLearner(tx, learner.id);
    const before = await getUserData(tx, learner.id);
    const out = await fn(tx);
    const after = await getUserData(tx, learner.id);
    if (!sameValue(before, after)) {
      await recordChange(tx, ctx, { table: "users", key: learner.id, action: "update", entity: "learner data", summary: `${what} (as ${learner.name})` }, before, after);
    }
    return out;
  };
  return outer ? run(outer) : prisma.$transaction(run, { timeout: 30_000 });
}
