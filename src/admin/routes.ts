import { Router } from "express";
import { requireRealAdmin } from "../middleware/auth.js";
import { validate } from "../middleware/validate.js";
import { ActAsBody, CategoryBody, CouponBody, FeaturedBody, RefundBody, RevertBody, SlugBody, UserPatchSchema } from "../schemas/admin.js";
import * as c from "./controller.js";

/** Every /admin endpoint checks the REAL user's role, so an admin who is acting as a student can still use them. */
export const adminRoutes = Router();
adminRoutes.use(requireRealAdmin);

adminRoutes.get("/overview", c.overview);

adminRoutes.get("/users", c.listUsers);
adminRoutes.patch("/users/:id", validate({ body: UserPatchSchema }), c.updateUser);
adminRoutes.post("/users/:id/ban", c.ban);
adminRoutes.post("/users/:id/unban", c.unban);
adminRoutes.post("/users/:id/reset-password", c.resetPassword);
adminRoutes.delete("/users/:id", c.deleteUser);
adminRoutes.post("/users/:id/restore", c.restoreUser);
adminRoutes.get("/users/:id/learning", c.userLearning);
adminRoutes.post("/users/:id/enrollments", validate({ body: SlugBody }), c.enroll);
adminRoutes.delete("/users/:id/enrollments/:slug", c.unenroll);
adminRoutes.post("/users/:id/enrollments/:slug/reset-progress", c.resetProgress);

adminRoutes.get("/orders", c.listOrders);
adminRoutes.post("/orders/:orderId/refund", validate({ body: RefundBody }), c.refund);

adminRoutes.get("/reviews", c.listReviews);
adminRoutes.post("/reviews/:id/hide", c.hideReview);
adminRoutes.post("/reviews/:id/restore", c.restoreReview);

adminRoutes.get("/courses", c.listCourses);
adminRoutes.patch("/courses/:slug/featured", validate({ body: FeaturedBody }), c.setFeatured);
adminRoutes.post("/courses/:slug/restore", c.restoreCourse);

adminRoutes.get("/categories", c.listCategories);
adminRoutes.post("/categories", validate({ body: CategoryBody }), c.createCategory);
adminRoutes.put("/categories/:slug", validate({ body: CategoryBody }), c.updateCategory);
adminRoutes.delete("/categories/:slug", c.deleteCategory);
adminRoutes.post("/categories/:slug/restore", c.restoreCategory);

adminRoutes.get("/coupons", c.listCoupons);
adminRoutes.post("/coupons", validate({ body: CouponBody }), c.createCoupon);
adminRoutes.put("/coupons/:code", validate({ body: CouponBody }), c.updateCoupon);
adminRoutes.delete("/coupons/:code", c.deleteCoupon);
adminRoutes.post("/coupons/:code/restore", c.restoreCoupon);

adminRoutes.delete("/qa/:threadId", c.deleteQuestion);

adminRoutes.get("/audit", c.audit);
adminRoutes.post("/audit/:id/revert", validate({ body: RevertBody }), c.revertEntry);

adminRoutes.post("/act-as", validate({ body: ActAsBody }), c.actAs);
adminRoutes.post("/act-as/exit", c.exitActAs);
