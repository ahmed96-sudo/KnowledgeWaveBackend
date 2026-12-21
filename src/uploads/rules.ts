// Ported from the frontend's src/lib/builder/draft.ts (validateVideoFile).
export const MAX_VIDEO_BYTES = 500 * 1024 * 1024;
export const VIDEO_TYPES = ["video/mp4", "video/webm"] as const;
export const EXTENSIONS: Record<string, string> = { "video/mp4": "mp4", "video/webm": "webm" };

/** The error is the message the frontend maps to text: "type", "empty" or "size". */
export function validateVideoFile(file: { type: string; size: number }): null | "type" | "size" | "empty" {
  if (!(VIDEO_TYPES as readonly string[]).includes(file.type)) return "type";
  if (file.size === 0) return "empty";
  if (file.size > MAX_VIDEO_BYTES) return "size";
  return null;
}

/** Do the first bytes look like the container the client claims? MP4: "ftyp" at byte 4. WebM: the EBML header 1A 45 DF A3. */
export function looksLikeVideo(head: Buffer, mimeType: string): boolean {
  if (mimeType === "video/mp4") return head.length >= 8 && head.subarray(4, 8).toString("latin1") === "ftyp";
  if (mimeType === "video/webm") return head.length >= 4 && head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3;
  return false;
}
