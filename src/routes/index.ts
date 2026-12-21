import { Router } from "express";
import { adminRoutes } from "../admin/routes.js";
import { authRoutes } from "../auth/routes.js";
import { catalogRoutes } from "../catalog/routes.js";
import { commerceRoutes } from "../commerce/routes.js";
import { instructorRoutes } from "../instructor/routes.js";
import { learningRoutes } from "../learning/routes.js";
import { qaRoutes } from "../qa/routes.js";
import { quizRoutes } from "../quiz/routes.js";
import { uploadRoutes } from "../uploads/routes.js";
import { siteRoutes } from "../site/routes.js";

export const routes = Router();

routes.get("/health", (_req, res) => {
  res.json({ ok: true });
});

routes.use("/auth", authRoutes);
routes.use(siteRoutes); // /contact, /newsletter
routes.use("/me", learningRoutes); // /me/learning, /me/enrollments, ...
routes.use("/admin", adminRoutes);
routes.use("/instructor", instructorRoutes); // /instructor/courses, /dashboard, /students, /questions
routes.use(uploadRoutes); // /uploads/videos..., /assets/:id/stream
routes.use(commerceRoutes); // /me/orders, /coupons/validate
routes.use(quizRoutes); // /courses/:slug/quiz, /courses/:slug/quiz-attempts
routes.use(qaRoutes); // /courses/:slug/lessons/:lessonId/qa, /qa/:threadId/replies
routes.use(catalogRoutes); // /courses, /categories, /instructors, /roadmaps, /testimonials, /search

// Each phase mounts its router here: routes.use("/courses", ...), routes.use("/me", ...), ...
