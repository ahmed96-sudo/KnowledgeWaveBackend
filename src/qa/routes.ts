import { Router } from "express";
import { z } from "zod";
import { requireAuth } from "../middleware/auth.js";
import { validate } from "../middleware/validate.js";
import * as c from "./controller.js";

const body = z.object({ text: z.string().trim().min(1).max(2000) });

export const qaRoutes = Router();

qaRoutes.get("/courses/:slug/lessons/:lessonId/qa", requireAuth, c.list);
qaRoutes.post("/courses/:slug/lessons/:lessonId/qa", requireAuth, validate({ body }), c.ask);
qaRoutes.post("/qa/:threadId/replies", requireAuth, validate({ body }), c.reply);
