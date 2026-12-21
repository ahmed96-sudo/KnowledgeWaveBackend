import { Router } from "express";
import { z } from "zod";
import { requireRole } from "../middleware/auth.js";
import { validate } from "../middleware/validate.js";
import * as c from "./controller.js";

export const uploadRoutes = Router();

const instructors = requireRole("instructor", "admin");
uploadRoutes.post("/uploads/videos", instructors, validate({ body: z.object({ fileName: z.string().min(1).max(255), mimeType: z.string().max(100), sizeBytes: z.number().int().nonnegative() }) }), c.start);
// the raw video bytes: no JSON body, so no validate() here (the service checks type and size)
uploadRoutes.put("/uploads/videos/:assetId/content", instructors, c.content);
uploadRoutes.post(
  "/uploads/videos/:assetId/complete",
  instructors,
  validate({ body: z.object({ durationSec: z.number().finite().positive().max(86_400), thumbnail: z.string().max(300_000).regex(/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/).optional() }) }),
  c.complete,
);
// <video src> sends the session cookie, so playback needs no extra header; visibility is decided per asset
uploadRoutes.get("/assets/:assetId/stream", c.stream);
