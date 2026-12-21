import type { Request, Response } from "express";
import { idempotent } from "../idempotency/index.js";
import { auth } from "../middleware/auth.js";
import type { CheckoutInput } from "./pricing.js";
import * as service from "./service.js";

/** `Idempotency-Key` REQUIRED: a duplicate must never create a second order (or, with a real gateway, a second charge). */
export const checkout = idempotent({ required: true }, async (req, tx) => ({
  status: 201,
  body: await service.checkout(auth(req).effectiveUser.id, req.body as { slugs: string[]; card: CheckoutInput; coupon?: string }, new Date(), tx),
}));

export const validateCoupon = async (req: Request, res: Response) => void res.json(await service.validateCoupon((req.body as { code: string }).code));
