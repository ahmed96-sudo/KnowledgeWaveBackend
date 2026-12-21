// DB-free: the upload rules.
import { describe, expect, it } from "vitest";
import { MAX_VIDEO_BYTES, looksLikeVideo, validateVideoFile } from "../src/uploads/rules.js";
import { uploadedAssetIds } from "../src/uploads/service.js";

describe("validateVideoFile (the frontend's rules)", () => {
  it("accepts mp4 and webm up to 500 MB", () => {
    expect(validateVideoFile({ type: "video/mp4", size: 1 })).toBeNull();
    expect(validateVideoFile({ type: "video/webm", size: MAX_VIDEO_BYTES })).toBeNull();
  });

  it("type, empty and size errors", () => {
    expect(validateVideoFile({ type: "video/avi", size: 10 })).toBe("type");
    expect(validateVideoFile({ type: "", size: 10 })).toBe("type");
    expect(validateVideoFile({ type: "video/mp4", size: 0 })).toBe("empty");
    expect(validateVideoFile({ type: "video/mp4", size: MAX_VIDEO_BYTES + 1 })).toBe("size");
    expect(MAX_VIDEO_BYTES).toBe(524_288_000);
  });
});

describe("looksLikeVideo", () => {
  const mp4 = Buffer.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
  const webm = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0, 0, 0, 0, 0]);

  it("recognises the container by its first bytes", () => {
    expect(looksLikeVideo(mp4, "video/mp4")).toBe(true);
    expect(looksLikeVideo(webm, "video/webm")).toBe(true);
  });

  it("rejects the wrong container, text and empty files", () => {
    expect(looksLikeVideo(webm, "video/mp4")).toBe(false);
    expect(looksLikeVideo(mp4, "video/webm")).toBe(false);
    expect(looksLikeVideo(Buffer.from("<html>not a video</html>"), "video/mp4")).toBe(false);
    expect(looksLikeVideo(Buffer.alloc(0), "video/mp4")).toBe(false);
    expect(looksLikeVideo(mp4, "video/ogg")).toBe(false);
  });
});

describe("uploadedAssetIds", () => {
  it("collects the uploaded videos of lessons and of the preview, once each, and skips YouTube", () => {
    const up = (assetId: string) => ({ type: "upload", assetId });
    const course = {
      previewVideo: up("a1"),
      sections: [{ lessons: [{ video: up("a1") }, { video: { type: "youtube", id: "dQw4w9WgXcQ" } }] }, { lessons: [{ video: up("a2") }] }],
    };
    expect(uploadedAssetIds(course).sort()).toEqual(["a1", "a2"]);
    expect(uploadedAssetIds({ previewVideo: { type: "youtube", id: "x" }, sections: [] })).toEqual([]);
  });
});
