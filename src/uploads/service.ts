import { randomUUID } from "node:crypto";
import { open, rename, rm, stat } from "node:fs/promises";
import type { Readable } from "node:stream";
import type { Viewer } from "../catalog/visibility.js";
import { ApiError } from "../lib/errors.js";
import { prisma, type Tx } from "../lib/prisma.js";
import { assetPath, fileError, removeAssetFiles, writeStream } from "./storage.js";
import { EXTENSIONS, looksLikeVideo, validateVideoFile } from "./rules.js";

const MAX_PENDING_PER_USER = 20;
export const STALE_PENDING_MS = 24 * 3_600_000;

/** Step 1: validate what the browser is about to send and reserve an asset. */
export async function startUpload(userId: string, input: { fileName: string; mimeType: string; sizeBytes: number }) {
  const bad = validateVideoFile({ type: input.mimeType, size: input.sizeBytes });
  if (bad) throw fileError(bad);
  if ((await prisma.asset.count({ where: { ownerUserId: userId, status: "pending" } })) >= MAX_PENDING_PER_USER) {
    throw new ApiError("tooManyRequests", "Too many unfinished uploads: finish or wait for them to expire");
  }
  const id = randomUUID();
  await prisma.asset.create({ data: { id, ownerUserId: userId, kind: "video", mimeType: input.mimeType, sizeBytes: input.sizeBytes, storageKey: `videos/${id}.${EXTENSIONS[input.mimeType]}`, status: "pending" } });
  // development: the bytes come straight back to this API; with S3/R2 this becomes a presigned URL and nothing else changes
  return { assetId: id, uploadUrl: `/api/uploads/videos/${id}/content`, method: "PUT" as const, headers: { "Content-Type": input.mimeType } };
}

async function ownPending(userId: string, assetId: string) {
  const asset = await prisma.asset.findUnique({ where: { id: assetId } });
  if (!asset || asset.ownerUserId !== userId) throw new ApiError("notFound", "Upload not found"); // not yours: same answer as missing
  if (asset.status !== "pending") throw new ApiError("invalid", "This video was already uploaded");
  return asset;
}

/** Step 2: the bytes. Streamed to disk, never held in memory; the size is checked as it arrives. */
export async function receiveContent(userId: string, assetId: string, body: Readable, headers: { contentType?: string; contentLength?: string }) {
  const asset = await ownPending(userId, assetId);
  if (headers.contentType?.split(";")[0]?.trim() !== asset.mimeType) throw fileError("type");
  const declared = Number(headers.contentLength);
  if (!Number.isInteger(declared) || declared !== asset.sizeBytes) throw fileError(declared > asset.sizeBytes ? "size" : "invalid");

  const finalPath = assetPath(asset.storageKey);
  const part = `${finalPath}.part`;
  const bytes = await writeStream(body, part, asset.sizeBytes);
  if (bytes !== asset.sizeBytes) {
    await rm(part, { force: true });
    throw fileError("invalid");
  }
  await rename(part, finalPath);
}

/** Step 3: check the stored file really is the video that was announced, then mark the asset ready. */
export async function completeUpload(userId: string, assetId: string, input: { durationSec: number; thumbnail?: string }) {
  const asset = await ownPending(userId, assetId);
  const file = assetPath(asset.storageKey);
  const size = await stat(file).then((s) => s.size, () => -1);
  if (size !== asset.sizeBytes) throw new ApiError("invalid", "The file has not been uploaded completely");
  const head = Buffer.alloc(12);
  const fh = await open(file, "r");
  try {
    await fh.read(head, 0, 12, 0);
  } finally {
    await fh.close();
  }
  if (!looksLikeVideo(head, asset.mimeType)) {
    await removeAssetFiles(asset.storageKey);
    throw new ApiError("invalid", "The file is not a valid video");
  }
  const durationSec = Math.max(1, Math.round(input.durationSec));
  await prisma.asset.update({ where: { id: assetId }, data: { status: "ready", durationSec, thumbnail: input.thumbnail ?? null } });
  return { assetId, mimeType: asset.mimeType, durationSec, ...(input.thumbnail ? { thumbnail: input.thumbnail } : {}) };
}

// ---------------------------------------------------------------- playback

/** Who may play an asset: BACKEND_SPEC §9. */
export async function canStream(viewer: Viewer, asset: { id: string; ownerUserId: string }): Promise<boolean> {
  const [lessons, previews] = await Promise.all([
    prisma.lesson.findMany({ where: { video: { path: ["assetId"], equals: asset.id } }, select: { preview: true, section: { select: { course: { select: { slug: true, status: true, deletedAt: true } } } } } }),
    prisma.course.findMany({ where: { previewVideo: { path: ["assetId"], equals: asset.id } }, select: { slug: true, status: true, deletedAt: true } }),
  ]);
  const isPublic = (c: { status: string; deletedAt: Date | null }) => c.status === "published" && !c.deletedAt;
  // anyone: the free preview lesson, or the preview video, of a public course
  if (lessons.some((l) => l.preview && isPublic(l.section.course)) || previews.some(isPublic)) return true;
  if (!viewer) return false;
  if (viewer.isAdmin || viewer.userId === asset.ownerUserId) return true;
  const slugs = [...new Set([...lessons.map((l) => l.section.course.slug), ...previews.map((c) => c.slug)])];
  // enrolled learners, even in a course that was unpublished or deleted since
  return !!(await prisma.enrollment.findFirst({ where: { userId: viewer.userId, courseSlug: { in: slugs } }, select: { userId: true } }));
}

// ---------------------------------------------------------------- cleanup

/** The ids of uploaded videos a course (as loaded with its sections) uses. */
export function uploadedAssetIds(course: { previewVideo: unknown; sections: { lessons: { video: unknown }[] }[] }): string[] {
  const videos = [course.previewVideo, ...course.sections.flatMap((s) => s.lessons.map((l) => l.video))] as { type?: string; assetId?: string }[];
  return [...new Set(videos.flatMap((v) => (v?.type === "upload" && v.assetId ? [v.assetId] : [])))];
}

/**
 * Deletes (row and file) the candidate assets that no lesson or preview uses any more. Soft-deleting a course never
 * calls this: enrolled learners keep their videos.
 * ponytail: runs inside the caller's transaction but deletes files at once; if that transaction rolled back after this,
 * a still-referenced video would lose its file. The only later step is a single status update, so it is accepted.
 */
export async function releaseUnusedAssets(db: Tx, ids: string[]) {
  for (const id of ids) {
    const uses =
      (await db.lesson.count({ where: { video: { path: ["assetId"], equals: id } } })) + (await db.course.count({ where: { previewVideo: { path: ["assetId"], equals: id } } }));
    if (uses > 0) continue;
    const asset = await db.asset.findUnique({ where: { id } });
    if (!asset) continue;
    await db.asset.delete({ where: { id } });
    await removeAssetFiles(asset.storageKey);
  }
}

/** Uploads that were announced but never finished (older than a day): row and any partial file. */
export async function purgeStaleUploads(now = new Date()) {
  const stale = await prisma.asset.findMany({ where: { status: "pending", createdAt: { lt: new Date(now.getTime() - STALE_PENDING_MS) } } });
  for (const a of stale) {
    await removeAssetFiles(a.storageKey);
    await prisma.asset.delete({ where: { id: a.id } });
  }
  return stale.length;
}
