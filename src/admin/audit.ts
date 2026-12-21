import type { Request } from "express";
import { Prisma, type AuditAction, type AuditLog } from "../generated/prisma/client.js";
import { ApiError } from "../lib/errors.js";
import { prisma, type Tx } from "../lib/prisma.js";
import type { AuditEntry } from "../schemas/admin.js";
import { sameValue } from "./canonical.js";
import { lockLearner } from "./learner.js";
import { applySnapshot, isTable, readSnapshot, type Table } from "./snapshots.js";

/** Who made a change: the REAL admin, plus the account they were acting as (if any). */
export type AuditCtx = { actorId: string; actorName: string; actingAs?: { id: string; name: string } };

/** Only changes made by a real admin are audited (also while acting as someone). Everybody else gets `null`. */
export function auditCtx(req: Request): AuditCtx | null {
  const a = req.auth;
  if (!a || a.realUser.role !== "admin") return null;
  return { actorId: a.realUser.id, actorName: a.realUser.name, ...(a.acting ? { actingAs: { id: a.effectiveUser.id, name: a.effectiveUser.name } } : {}) };
}

export type ChangeMeta = { table: Table; key: string; action: AuditAction; entity: string; summary: string };

const json = (v: unknown) => (v === null || v === undefined ? Prisma.DbNull : (v as Prisma.InputJsonValue)); // DB NULL = "did not exist"

/** Entries sort by time, so each one gets a strictly later timestamp than the last one this process wrote (no ties within a millisecond). */
let lastAt = 0;
const nextAt = () => new Date((lastAt = Math.max(Date.now(), lastAt + 1)));

export function recordChange(db: Tx, ctx: AuditCtx, meta: ChangeMeta, before: unknown, after: unknown, extra: { revertOf?: string } = {}) {
  return db.auditLog.create({
    data: {
      at: nextAt(),
      actorId: ctx.actorId, actorName: ctx.actorName,
      actingAsId: ctx.actingAs?.id ?? null, actingAsName: ctx.actingAs?.name ?? null,
      action: meta.action, entity: meta.entity, summary: meta.summary,
      tableName: meta.table, entityKey: meta.key,
      before: json(before), after: json(after),
      revertOf: extra.revertOf ?? null,
    },
  });
}

/**
 * Runs `mutate` and, for a real admin (`ctx` set), records table[key] before and after IN THE SAME TRANSACTION, so a
 * change can never exist without its audit entry (or the other way round). Everybody else just runs `mutate`.
 */
export async function audited<T>(db: Tx, ctx: AuditCtx | null, meta: ChangeMeta, mutate: () => Promise<T>): Promise<T> {
  if (!ctx) return mutate();
  if (meta.table === "users") await lockLearner(db, meta.key);
  const before = await readSnapshot(db, meta.table, meta.key);
  const out = await mutate();
  await recordChange(db, ctx, meta, before, await readSnapshot(db, meta.table, meta.key));
  return out;
}

export const toEntry = (r: AuditLog): AuditEntry => ({
  id: r.id,
  at: r.at.toISOString(),
  actorId: r.actorId,
  actorName: r.actorName,
  ...(r.actingAsId ? { actingAs: { id: r.actingAsId, name: r.actingAsName ?? r.actingAsId } } : {}),
  action: r.action,
  entity: r.entity,
  summary: r.summary,
  table: r.tableName,
  key: r.entityKey,
  before: r.before ?? null,
  after: r.after ?? null,
  ...(r.revertedBy ? { revertedBy: r.revertedBy } : {}),
  ...(r.revertOf ? { revertOf: r.revertOf } : {}),
});

/** Newest first. */
export async function listAudit(limit?: number): Promise<AuditEntry[]> {
  const rows = await prisma.auditLog.findMany({ orderBy: [{ at: "desc" }, { id: "desc" }], ...(limit ? { take: limit } : {}) });
  return rows.map(toEntry);
}

/**
 * Reverts one entry by writing its `before` back (BACKEND_SPEC §8.1). The revert is itself an entry, so reverting a
 * revert is "redo". Refuses (409 `conflict`) when table[key] is no longer what the entry left behind, unless `force`.
 */
export function revert(ctx: AuditCtx, id: string, force: boolean): Promise<AuditEntry> {
  return prisma.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT id FROM audit_log WHERE id = ${id} FOR UPDATE`; // two simultaneous reverts of one entry: the second waits, then sees revertedBy
      const entry = await tx.auditLog.findUnique({ where: { id } });
      if (!entry) throw new ApiError("invalid", "Audit entry not found");
      if (entry.revertedBy) throw new ApiError("invalid", "This change was already reverted");
      if (!isTable(entry.tableName)) throw new ApiError("invalid", `Unknown table: ${entry.tableName}`);
      const table = entry.tableName;
      if (table === "users") await lockLearner(tx, entry.entityKey);

      const current = await readSnapshot(tx, table, entry.entityKey);
      if (!force && !sameValue(current, entry.after)) throw new ApiError("conflict", "This has changed since; revert anyway to overwrite it");

      await applySnapshot(tx, table, entry.entityKey, entry.before ?? null);
      const created = await recordChange(
        tx, ctx,
        { table, key: entry.entityKey, action: "revert", entity: entry.entity, summary: entry.summary },
        current,
        await readSnapshot(tx, table, entry.entityKey),
        { revertOf: entry.id },
      );
      await tx.auditLog.update({ where: { id }, data: { revertedBy: created.id } });
      return toEntry(created);
    },
    { timeout: 30_000 },
  );
}
