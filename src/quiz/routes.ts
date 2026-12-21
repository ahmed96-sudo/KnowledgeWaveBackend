import { Router } from "express";
import { z } from "zod";
import { auditWhenActing } from "../admin/acting-audit.js";
import { requireAuth } from "../middleware/auth.js";
import { validate } from "../middleware/validate.js";
import * as c from "./controller.js";

export const quizRoutes = Router();

quizRoutes.get("/courses/:slug/quiz", requireAuth, c.quiz);
quizRoutes.post(
  "/courses/:slug/quiz-attempts",
  requireAuth,
  validate({ body: z.object({ answers: z.array(z.number().int().min(-1).max(3)).max(200), durationSec: z.number().finite().nonnegative().max(86_400) }) }),
  auditWhenActing("Took a quiz"),
  c.attempt,
);
