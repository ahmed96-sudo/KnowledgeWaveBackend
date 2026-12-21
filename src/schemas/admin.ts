// Appendix A of BACKEND_SPEC.md (from the frontend's src/lib/schemas/admin.ts), plus the admin request bodies.
import { z } from "zod";
import { CategorySchema } from "./course.js";
import { RoleSchema } from "./common.js";

export const CouponSchema = z.object({
  code: z.string().min(3).max(20),
  percent: z.number().int().min(1).max(100),
  active: z.boolean(),
  deletedAt: z.string().optional(),
});
export type Coupon = z.infer<typeof CouponSchema>;

/**
 * Every admin change is "set table[key] to a value". Storing before/after makes any change revertible,
 * including reverts themselves (a revert is just another change).
 */
export const AuditEntrySchema = z.object({
  id: z.string(),
  at: z.string(),
  actorId: z.string(),
  actorName: z.string(),
  actingAs: z.object({ id: z.string(), name: z.string() }).optional(),
  action: z.enum(["create", "update", "delete", "restore", "revert", "refund", "ban", "unban"]),
  entity: z.string(),
  summary: z.string(),
  table: z.string(),
  key: z.string(),
  before: z.unknown().nullable(),
  after: z.unknown().nullable(),
  revertedBy: z.string().optional(),
  revertOf: z.string().optional(),
});
export type AuditEntry = z.infer<typeof AuditEntrySchema>;

// ---- request bodies (only the shape; business rules live in the service)
export const UserPatchSchema = z.object({ name: z.string().trim().min(1).max(100), email: z.email({ message: "invalidEmail" }), role: RoleSchema });
export const SlugBody = z.object({ slug: z.string().min(1) });
export const FeaturedBody = z.object({ featured: z.boolean() });
export const RefundBody = z.object({ userId: z.string().min(1) });
export const CategoryBody = CategorySchema.omit({ deletedAt: true }).extend({ slug: z.string().trim().min(1).max(80) });
export const CouponBody = CouponSchema.omit({ deletedAt: true }).extend({ code: z.string().trim().toUpperCase().min(3).max(20) });
export const RevertBody = z.object({ force: z.boolean().optional() }).optional();
export const ActAsBody = z.object({ userId: z.string().min(1) });
