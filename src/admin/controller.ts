import type { Request, Response } from "express";
import { setHintCookies } from "../auth/session.js";
import { toUser } from "../auth/service.js";
import { sha256 } from "../lib/hash.js";
import { prisma } from "../lib/prisma.js";
import { ApiError } from "../lib/errors.js";
import { auth } from "../middleware/auth.js";
import { idempotent } from "../idempotency/index.js";
import type { Category } from "../schemas/course.js";
import type { Coupon } from "../schemas/admin.js";
import { auditCtx, listAudit, revert, type AuditCtx } from "./audit.js";
import * as s from "./service.js";

/** `requireRealAdmin` ran first, so there is always an audit context. */
const ctx = (req: Request): AuditCtx => auditCtx(req)!;
const p = (req: Request, name: string) => String(req.params[name]);
const body = <T>(req: Request) => req.body as T;
const noContent = (res: Response) => void res.status(204).end();

/** Wraps a handler that answers 204. */
const done = (fn: (req: Request) => Promise<unknown>) => async (req: Request, res: Response) => {
  await fn(req);
  noContent(res);
};
const data = (fn: (req: Request) => Promise<unknown>) => async (req: Request, res: Response) => void res.json(await fn(req));

export const overview = data(() => s.overview());

export const listUsers = data(() => s.listUsers());
export const updateUser = done((req) => s.updateUser(ctx(req), p(req, "id"), body(req)));
export const ban = done((req) => s.banUser(ctx(req), p(req, "id")));
export const unban = done((req) => s.unbanUser(ctx(req), p(req, "id")));
export const resetPassword = done((req) => s.resetPassword(ctx(req), p(req, "id")));
export const deleteUser = done((req) => s.deleteUser(ctx(req), p(req, "id")));
export const restoreUser = done((req) => s.restoreUser(ctx(req), p(req, "id")));
export const userLearning = data((req) => s.userLearning(p(req, "id")));
export const enroll = done((req) => s.enrollUser(ctx(req), p(req, "id"), body<{ slug: string }>(req).slug));
export const unenroll = done((req) => s.unenrollUser(ctx(req), p(req, "id"), p(req, "slug")));
export const resetProgress = done((req) => s.resetProgress(ctx(req), p(req, "id"), p(req, "slug")));

export const listOrders = data(() => s.listOrders());
/** `Idempotency-Key` honoured: a double click on "Refund" must not fail the second time with a confusing `invalid`. */
export const refund = idempotent({}, async (req, tx) => {
  await s.refundOrder(ctx(req), p(req, "orderId"), body<{ userId: string }>(req).userId, tx);
  return { status: 204 };
});

export const listReviews = data(() => s.listReviews());
export const hideReview = done((req) => s.setReviewHidden(ctx(req), p(req, "id"), true));
export const restoreReview = done((req) => s.setReviewHidden(ctx(req), p(req, "id"), false));

export const listCourses = data(() => s.listCourses());
export const setFeatured = done((req) => s.setFeatured(ctx(req), p(req, "slug"), body<{ featured: boolean }>(req).featured));
export const restoreCourse = done((req) => s.restoreCourse(ctx(req), p(req, "slug")));

export const listCategories = data(() => s.listCategories());
export const createCategory = done((req) => s.createCategory(ctx(req), body<Category>(req)));
export const updateCategory = done((req) => s.updateCategory(ctx(req), p(req, "slug"), body<Category>(req)));
export const deleteCategory = done((req) => s.setCategoryDeleted(ctx(req), p(req, "slug"), true));
export const restoreCategory = done((req) => s.setCategoryDeleted(ctx(req), p(req, "slug"), false));

export const listCoupons = data(() => s.listCoupons());
export const createCoupon = done((req) => s.createCoupon(ctx(req), body<Coupon>(req)));
export const updateCoupon = done((req) => s.updateCoupon(ctx(req), p(req, "code").trim().toUpperCase(), body<Coupon>(req)));
export const deleteCoupon = done((req) => s.setCouponDeleted(ctx(req), p(req, "code").trim().toUpperCase(), true));
export const restoreCoupon = done((req) => s.setCouponDeleted(ctx(req), p(req, "code").trim().toUpperCase(), false));

export const deleteQuestion = done((req) => s.deleteThread(p(req, "threadId")));

export const audit = data(() => listAudit());
export const revertEntry = data((req) => revert(ctx(req), p(req, "id"), !!body<{ force?: boolean } | undefined>(req)?.force));

// ---------------------------------------------------------------- acting as someone

/** Starts (or, with yourself as the target, ends) acting as another account. The target must be active. */
export async function actAs(req: Request, res: Response) {
  const a = auth(req);
  const target = await prisma.user.findUnique({ where: { id: body<{ userId: string }>(req).userId } });
  if (!target) throw new ApiError("notFound", "User not found");
  if (target.deletedAt || target.bannedAt) throw new ApiError("invalid", "You cannot act as a deleted or banned account");
  const self = target.id === a.realUser.id;
  await prisma.session.update({ where: { id: sha256(a.sid) }, data: { actingAsUserId: self ? null : target.id } });
  setHintCookies(res, target, !self);
  res.json(toUser(target));
}

export async function exitActAs(req: Request, res: Response) {
  const a = auth(req);
  await prisma.session.update({ where: { id: sha256(a.sid) }, data: { actingAsUserId: null } });
  setHintCookies(res, a.realUser, false);
  res.json(toUser(a.realUser));
}
