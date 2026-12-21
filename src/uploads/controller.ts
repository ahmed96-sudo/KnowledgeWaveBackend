import type { Request, Response } from "express";
import { viewerOf } from "../catalog/visibility.js";
import { ApiError } from "../lib/errors.js";
import { prisma } from "../lib/prisma.js";
import { auth } from "../middleware/auth.js";
import * as service from "./service.js";
import { assetPath } from "./storage.js";

const uid = (req: Request) => auth(req).effectiveUser.id;

export const start = async (req: Request, res: Response) => void res.status(201).json(await service.startUpload(uid(req), req.body as { fileName: string; mimeType: string; sizeBytes: number }));

export const content = async (req: Request, res: Response) => {
  await service.receiveContent(uid(req), String(req.params.assetId), req, { contentType: req.get("content-type"), contentLength: req.get("content-length") });
  res.status(204).end();
};

export const complete = async (req: Request, res: Response) =>
  void res.json(await service.completeUpload(uid(req), String(req.params.assetId), req.body as { durationSec: number; thumbnail?: string }));

/** Range requests (206/416), ETag and conditional requests are handled by `sendFile`. */
export async function stream(req: Request, res: Response) {
  const asset = await prisma.asset.findUnique({ where: { id: String(req.params.assetId) } });
  if (!asset || asset.status !== "ready" || !(await service.canStream(viewerOf(req), asset))) throw new ApiError("notFound", "Video not found");
  await new Promise<void>((resolve, reject) => {
    res.sendFile(assetPath(asset.storageKey), { acceptRanges: true, headers: { "Content-Type": asset.mimeType, "X-Content-Type-Options": "nosniff", "Cache-Control": "private, max-age=3600" } }, (err) => {
      if (!err) return resolve();
      const code = (err as NodeJS.ErrnoException).code;
      if (res.headersSent) return resolve(); // the client went away mid-stream
      reject(code === "ENOENT" ? new ApiError("notFound", "Video not found") : err);
    });
  });
}
