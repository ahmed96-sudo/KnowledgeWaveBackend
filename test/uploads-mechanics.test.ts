// DB-free: streaming a body to disk, and the Range behaviour of Express's sendFile that playback relies on.
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ApiError } from "../src/lib/errors.js";
import { errorHandler } from "../src/middleware/error.js";
import { writeStream } from "../src/uploads/storage.js";
import { sendVideo } from "../src/uploads/stream.js";

let dir: string;
beforeAll(async () => void (dir = await mkdtemp(path.join(os.tmpdir(), "kw-mech-"))));
afterAll(() => rm(dir, { recursive: true, force: true }));

describe("writeStream", () => {
  it("writes the body to disk (creating folders) and returns the byte count", async () => {
    const file = path.join(dir, "a", "b", "video.part");
    const data = Buffer.from("x".repeat(100_000));
    const n = await writeStream(Readable.from([data.subarray(0, 40_000), data.subarray(40_000)]), file, 100_000);
    expect(n).toBe(100_000);
    expect(readFileSync(file).equals(data)).toBe(true);
  });

  it("stops with a 'size' validation error as soon as more than the limit arrives, and leaves no partial file", async () => {
    const file = path.join(dir, "too-big.part");
    const err = await writeStream(Readable.from([Buffer.alloc(60), Buffer.alloc(60)]), file, 100).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect([err.code, err.details]).toEqual(["validation", [{ path: "file", message: "size" }]]);
    expect(existsSync(file)).toBe(false);
  });

  it("an interrupted upload is an 'invalid' error and leaves no partial file", async () => {
    const file = path.join(dir, "cut.part");
    const body = new Readable({ read() { this.push(Buffer.alloc(10)); this.destroy(new Error("connection reset")); } });
    const err = await writeStream(body, file, 100).catch((e) => e);
    expect([err.code, existsSync(file)]).toEqual(["invalid", false]);
  });

  it("an empty body writes zero bytes", async () => {
    expect(await writeStream(Readable.from([]), path.join(dir, "empty.part"), 100)).toBe(0);
  });
});

describe("sendVideo (what /assets/:id/stream uses) answers Range requests", () => {
  const bytes = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 251));
  const app = express();
  const file = () => path.join(dir, "movie.bin");
  app.get("/v", async (_req, res) => sendVideo(res, file(), "video/mp4"));
  app.get("/missing", async (_req, res) => sendVideo(res, path.join(dir, "nope.bin"), "video/mp4"));
  app.use(errorHandler); // the same error handler as the real app: a 416 must NOT become a 500
  const binary = (res: NodeJS.ReadableStream, cb: (e: Error | null, b: Buffer) => void) => {
    const chunks: Buffer[] = [];
    res.on("data", (c: Buffer) => chunks.push(c));
    res.on("end", () => cb(null, Buffer.concat(chunks)));
  };
  const get = (range?: string) => {
    const r = request(app).get("/v").buffer(true).parse(binary as never);
    return range ? r.set("Range", range) : r;
  };
  beforeAll(() => writeFile(file(), bytes));

  it("200 with the whole file, the stored content type, and Accept-Ranges", async () => {
    const res = await get();
    expect([res.status, res.headers["content-type"], res.headers["accept-ranges"], res.headers["content-length"], res.headers["x-content-type-options"]]).toEqual([200, "video/mp4", "bytes", "1000", "nosniff"]);
    expect((res.body as Buffer).equals(bytes)).toBe(true);
  });

  it("206 for a range, an open range and a suffix range; 416 beyond the end", async () => {
    const part = await get("bytes=10-99");
    expect([part.status, part.headers["content-range"]]).toEqual([206, "bytes 10-99/1000"]);
    expect((part.body as Buffer).equals(bytes.subarray(10, 100))).toBe(true);
    expect((await get("bytes=990-")).headers["content-range"]).toBe("bytes 990-999/1000");
    expect((await get("bytes=-100")).headers["content-range"]).toBe("bytes 900-999/1000");
    const beyond = await get("bytes=5000-6000");
    expect([beyond.status, beyond.headers["content-range"]]).toEqual([416, "bytes */1000"]);
    expect((await get("bytes=999999999999-")).status).toBe(416);
  });

  it("a file that has disappeared from disk is a 404 in our error format", async () => {
    const res = await request(app).get("/missing");
    expect([res.status, res.body.error.code]).toEqual([404, "notFound"]);
  });
});
