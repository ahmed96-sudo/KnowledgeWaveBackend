import { Router } from "express";
import { z } from "zod";
import { requireRole } from "../middleware/auth.js";
import { validate } from "../middleware/validate.js";
import { CourseStatusSchema } from "../schemas/course.js";
import * as c from "./controller.js";
import { DraftSchema } from "./draft.js";

export const instructorRoutes = Router();
// the signed-in (or acted-as) user must be an instructor, or an admin
instructorRoutes.use(requireRole("instructor", "admin"));

instructorRoutes.get("/courses", c.list);
instructorRoutes.post("/courses", validate({ body: DraftSchema }), c.create);
instructorRoutes.get("/courses/:slug", c.get);
instructorRoutes.put("/courses/:slug", validate({ body: DraftSchema }), c.update);
instructorRoutes.patch("/courses/:slug/status", validate({ body: z.object({ status: CourseStatusSchema }) }), c.status);
instructorRoutes.delete("/courses/:slug", c.remove);
instructorRoutes.get("/courses/:slug/analytics", c.analytics);

instructorRoutes.get("/dashboard", c.dashboard);
instructorRoutes.get("/students", c.students);
instructorRoutes.get("/questions", c.questions);
instructorRoutes.post("/questions/:threadId/replies", validate({ body: z.object({ text: z.string().trim().min(1).max(2000) }) }), c.answer);
instructorRoutes.patch("/questions/:threadId", validate({ body: z.object({ resolved: z.boolean() }) }), c.resolve);
