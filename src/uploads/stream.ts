import type { Response } from "express";
import { ApiError } from "../lib/errors.js";

/**
 * Sends a stored video with Range support (206 partial content), ETag and conditional requests, all done by `sendFile`.
 * `sendFile` reports an unsatisfiable Range as an error with `status: 416` (and a `Content-Range: bytes * /size` header):
 * that is a normal answer for the player, not a server error.
 */
export function sendVideo(res: Response, file: string, mimeType: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    res.sendFile(
      file,
      { acceptRanges: true, headers: { "Content-Type": mimeType, "X-Content-Type-Options": "nosniff", "Cache-Control": "private, max-age=3600" } },
      (err) => {
        if (!err) return resolve();
        if (res.headersSent) return resolve(); // the client went away mid-stream
        const e = err as NodeJS.ErrnoException & { status?: number; headers?: Record<string, string> };
        if (e.status === 416) {
          res.status(416).set(e.headers ?? {}).end();
          return resolve();
        }
        reject(e.code === "ENOENT" ? new ApiError("notFound", "Video not found") : err);
      },
    );
  });
}
