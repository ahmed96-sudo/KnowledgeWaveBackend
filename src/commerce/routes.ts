import { Router } from "express";
import { z } from "zod";
import { auditWhenActing } from "../admin/acting-audit.js";
import { requireAuth } from "../middleware/auth.js";
import { createLimiter } from "../middleware/rate-limit.js";
import { validate } from "../middleware/validate.js";
import * as c from "./controller.js";

const str = z.string();
const CheckoutBody = z.object({
  slugs: z.array(z.string().min(1)).min(1).max(20),
  // only the SHAPE is checked here; whether the card is valid is cardInvalid, not validation
  card: z.object({ name: str.max(100), email: str.max(254), number: str.max(30), expiry: str.max(10), cvc: str.max(10) }),
  coupon: z.string().max(40).optional(),
});

const couponLimit = createLimiter({ windowMs: 60_000, limit: 30 }); // stops guessing codes

export const commerceRoutes = Router();

commerceRoutes.post("/me/orders", requireAuth, validate({ body: CheckoutBody }), auditWhenActing("Placed an order"), c.checkout);
commerceRoutes.post("/coupons/validate", couponLimit, validate({ body: z.object({ code: z.string().min(1).max(40) }) }), c.validateCoupon);
