import type { Request } from "express";
import { Router } from "express";
import { z } from "zod";
import { createLimiter } from "../middleware/rate-limit.js";
import { validate } from "../middleware/validate.js";
import { ContactSchema } from "../schemas/user.js";
import * as c from "./controller.js";

const HOUR = 3_600_000;
const emailOf = (req: Request) => String((req.body as { email?: string }).email ?? "").trim().toLowerCase();

// These forms are open to the world, so they are limited three ways: per IP, per target email (nobody can
// flood one inbox or one sender), and globally (many IPs together cannot flood the support inbox).
const contactByIp = createLimiter({ windowMs: HOUR, limit: 5, name: "contact-ip" });
const contactByEmail = createLimiter({ windowMs: HOUR, limit: 3, key: emailOf, name: "contact-email" });
const contactGlobal = createLimiter({ windowMs: HOUR, limit: 200, key: () => "contact", name: "contact-global" });
const newsletterByIp = createLimiter({ windowMs: HOUR, limit: 10, name: "newsletter-ip" });
const newsletterByEmail = createLimiter({ windowMs: HOUR, limit: 3, key: emailOf, name: "newsletter-email" });
const newsletterGlobal = createLimiter({ windowMs: HOUR, limit: 500, key: () => "newsletter", name: "newsletter-global" });

/** The frontend's contact schema plus upper bounds (it has none), so nobody can post megabytes. */
export const ContactBodySchema = ContactSchema.extend({
  name: z.string().min(2, { message: "nameShort" }).max(100),
  email: z.email({ message: "invalidEmail" }).max(254),
  message: z.string().min(10, { message: "messageShort" }).max(5000),
});
const NewsletterBodySchema = z.object({ email: z.email({ message: "invalidEmail" }).max(254) });

export const siteRoutes = Router();

siteRoutes.post("/contact", contactByIp, validate({ body: ContactBodySchema }), contactByEmail, contactGlobal, c.contact);
siteRoutes.post("/newsletter", newsletterByIp, validate({ body: NewsletterBodySchema }), newsletterByEmail, newsletterGlobal, c.subscribe);
siteRoutes.get("/newsletter/unsubscribe", validate({ query: z.object({ token: z.string().min(1).max(200) }) }), c.unsubscribe);
