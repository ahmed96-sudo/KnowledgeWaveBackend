// Needs the test database (docker compose up). Files go to a temporary folder (see vitest.config.ts).
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { Draft } from "../src/instructor/draft.js";
import { prisma } from "../src/lib/prisma.js";
import { purgeExpired } from "../src/lib/purge.js";
import { seedAll } from "../src/seed.js";
import { assetPath, storageRoot } from "../src/uploads/storage.js";
import { MAX_VIDEO_BYTES } from "../src/uploads/rules.js";
import { resetDb } from "./helpers/db.js";
import { H, agentFor, createUser } from "./helpers/users.js";

const app = createApp();
let counter = 0;
const uid = () => `${Date.now().toString(36)}${counter++}`;

beforeAll(async () => {
  await resetDb();
  await seedAll();
}, 60_000);
afterAll(async () => {
  await prisma.$disconnect();
  await rm(storageRoot(), { recursive: true, force: true });
});

/** A fake but well-formed file: the right first bytes, then a repeating pattern. */
const fakeMp4 = (size: number) => {
  const b = Buffer.alloc(size);
  Buffer.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]).copy(b);
  for (let i = 12; i < size; i++) b[i] = i % 251;
  return b;
};
const fakeWebm = (size: number) => {
  const b = Buffer.alloc(size);
  Buffer.from([0x1a, 0x45, 0xdf, 0xa3]).copy(b);
  return b;
};
const binary = (res: NodeJS.ReadableStream, cb: (err: Error | null, body: Buffer) => void) => {
  const chunks: Buffer[] = [];
  res.on("data", (c: Buffer) => chunks.push(c));
  res.on("end", () => cb(null, Buffer.concat(chunks)));
};

async function newInstructor() {
  const instructorId = `inst-${uid()}`;
  await prisma.instructor.create({ data: { id: instructorId, name: { en: "Up Loader", ar: "ر" }, headline: { en: "H", ar: "ع" }, bio: { en: "B", ar: "ن" } } });
  const user = await createUser({ role: "instructor", name: "Up Loader" });
  await prisma.user.update({ where: { id: user.id }, data: { instructorId } });
  return { user, instructorId, agent: await agentFor(app, user.email) };
}
type Agent = Awaited<ReturnType<typeof newInstructor>>["agent"];

/** start -> PUT bytes -> complete, the way the browser does it. */
async function uploadVideo(agent: Agent, bytes: Buffer, mimeType = "video/mp4", durationSec = 12.4) {
  const start = await agent.post("/api/uploads/videos").set(H).send({ fileName: "lesson.mp4", mimeType, sizeBytes: bytes.length });
  expect(start.status).toBe(201);
  const put = await agent.put(start.body.uploadUrl).set(H).set("Content-Type", mimeType).send(bytes);
  expect(put.status).toBe(204);
  const done = await agent.post(`/api/uploads/videos/${start.body.assetId}/complete`).set(H).send({ durationSec });
  expect(done.status).toBe(200);
  return { assetId: start.body.assetId as string, done };
}

const lesson = (id: string, assetId: string, preview: boolean) => ({ id, title: { en: `Lesson ${id}`, ar: "" }, durationSec: 60, video: { type: "upload" as const, assetId, mimeType: "video/mp4" }, preview });
function draft(instructorId: string, lessons: ReturnType<typeof lesson>[], over: Partial<Draft> = {}): Draft {
  const n = uid();
  return {
    instructorId, title: { en: `Video Course ${n}`, ar: "" }, subtitle: { en: "S", ar: "" }, description: { en: "A description that is long enough.", ar: "" },
    category: "development", level: "beginner", language: "en", price: 10, tags: [], outcomes: [{ en: "Learn", ar: "" }], requirements: [],
    sections: [{ id: `sec-${n}`, title: { en: "Intro", ar: "" }, lessons }], quiz: [], status: "published", ...over,
  };
}

describe("starting an upload", () => {
  it("needs an instructor or admin", async () => {
    const body = { fileName: "a.mp4", mimeType: "video/mp4", sizeBytes: 10 };
    expect((await request(app).post("/api/uploads/videos").set(H).send(body)).status).toBe(401);
    expect((await (await agentFor(app, (await createUser()).email)).post("/api/uploads/videos").set(H).send(body)).status).toBe(403);
  });

  it("returns where to PUT the bytes", async () => {
    const { agent } = await newInstructor();
    const res = await agent.post("/api/uploads/videos").set(H).send({ fileName: "a.mp4", mimeType: "video/mp4", sizeBytes: 1000 });
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ assetId: expect.any(String), uploadUrl: `/api/uploads/videos/${res.body.assetId}/content`, method: "PUT", headers: { "Content-Type": "video/mp4" } });
    expect(await prisma.asset.findUniqueOrThrow({ where: { id: res.body.assetId } })).toMatchObject({ status: "pending", mimeType: "video/mp4", sizeBytes: 1000 });
  });

  it("type, empty and size errors come back as details[0].message", async () => {
    const { agent } = await newInstructor();
    for (const [body, message] of [
      [{ fileName: "a.avi", mimeType: "video/avi", sizeBytes: 10 }, "type"],
      [{ fileName: "a.mp4", mimeType: "video/mp4", sizeBytes: 0 }, "empty"],
      [{ fileName: "a.mp4", mimeType: "video/mp4", sizeBytes: MAX_VIDEO_BYTES + 1 }, "size"],
    ] as const) {
      const res = await agent.post("/api/uploads/videos").set(H).send(body);
      expect([res.status, res.body.error.code, res.body.error.details[0].message]).toEqual([422, "validation", message]);
    }
    expect((await agent.post("/api/uploads/videos").set(H).send({ fileName: "", mimeType: "video/mp4", sizeBytes: 5 })).status).toBe(422);
  });

  it("limits unfinished uploads per user", async () => {
    const { agent } = await newInstructor();
    for (let i = 0; i < 20; i++) expect((await agent.post("/api/uploads/videos").set(H).send({ fileName: "a.mp4", mimeType: "video/mp4", sizeBytes: 5 })).status).toBe(201);
    const res = await agent.post("/api/uploads/videos").set(H).send({ fileName: "a.mp4", mimeType: "video/mp4", sizeBytes: 5 });
    expect([res.status, res.body.error.code]).toEqual([429, "tooManyRequests"]);
  });
});

describe("the upload flow", () => {
  it("stores the bytes, marks the asset ready and returns its metadata (mp4 and webm)", async () => {
    const { agent } = await newInstructor();
    const bytes = fakeMp4(5000);
    const { assetId, done } = await uploadVideo(agent, bytes, "video/mp4", 12.4);
    expect(done.body).toEqual({ assetId, mimeType: "video/mp4", durationSec: 12 });
    const row = await prisma.asset.findUniqueOrThrow({ where: { id: assetId } });
    expect(row).toMatchObject({ status: "ready", durationSec: 12 });
    expect(readFileSync(assetPath(row.storageKey)).equals(bytes)).toBe(true);
    expect(existsSync(`${assetPath(row.storageKey)}.part`)).toBe(false);

    const webm = await uploadVideo(agent, fakeWebm(800), "video/webm");
    expect(webm.done.body.mimeType).toBe("video/webm");
  });

  it("accepts a poster image and refuses anything else as a thumbnail", async () => {
    const { agent } = await newInstructor();
    const start = await agent.post("/api/uploads/videos").set(H).send({ fileName: "a.mp4", mimeType: "video/mp4", sizeBytes: 100 });
    await agent.put(start.body.uploadUrl).set(H).set("Content-Type", "video/mp4").send(fakeMp4(100));
    const url = `/api/uploads/videos/${start.body.assetId}/complete`;
    expect((await agent.post(url).set(H).send({ durationSec: 5, thumbnail: "javascript:alert(1)" })).status).toBe(422);
    expect((await agent.post(url).set(H).send({ durationSec: 0 })).status).toBe(422);
    const ok = await agent.post(url).set(H).send({ durationSec: 5, thumbnail: "data:image/jpeg;base64,/9j/4AAQ" });
    expect([ok.status, ok.body.thumbnail]).toEqual([200, "data:image/jpeg;base64,/9j/4AAQ"]);
  });

  it("refuses bytes of the wrong type or size, and other people's or finished uploads", async () => {
    const { agent } = await newInstructor();
    const other = await newInstructor();
    const start = await agent.post("/api/uploads/videos").set(H).send({ fileName: "a.mp4", mimeType: "video/mp4", sizeBytes: 100 });
    const url = start.body.uploadUrl as string;

    const wrongType = await agent.put(url).set(H).set("Content-Type", "video/webm").send(fakeMp4(100));
    expect([wrongType.status, wrongType.body.error.details[0].message]).toEqual([422, "type"]);
    const short = await agent.put(url).set(H).set("Content-Type", "video/mp4").send(fakeMp4(50));
    expect([short.status, short.body.error.code]).toEqual([422, "validation"]);
    const long = await agent.put(url).set(H).set("Content-Type", "video/mp4").send(fakeMp4(500));
    expect([long.status, long.body.error.details[0].message]).toEqual([422, "size"]);
    expect((await other.agent.put(url).set(H).set("Content-Type", "video/mp4").send(fakeMp4(100))).status).toBe(404); // not yours
    expect((await agent.put("/api/uploads/videos/nope/content").set(H).set("Content-Type", "video/mp4").send(fakeMp4(100))).status).toBe(404);
    expect((await prisma.asset.findUniqueOrThrow({ where: { id: start.body.assetId } })).status).toBe("pending");

    expect((await agent.put(url).set(H).set("Content-Type", "video/mp4").send(fakeMp4(100))).status).toBe(204);
    await agent.post(`/api/uploads/videos/${start.body.assetId}/complete`).set(H).send({ durationSec: 5 });
    const again = await agent.put(url).set(H).set("Content-Type", "video/mp4").send(fakeMp4(100));
    expect([again.status, again.body.error.code]).toEqual([422, "invalid"]);
    expect((await other.agent.post(`/api/uploads/videos/${start.body.assetId}/complete`).set(H).send({ durationSec: 5 })).status).toBe(404);
  });

  it("complete checks the file: it must exist, be complete, and really be that kind of video", async () => {
    const { agent } = await newInstructor();
    const start = await agent.post("/api/uploads/videos").set(H).send({ fileName: "a.mp4", mimeType: "video/mp4", sizeBytes: 100 });
    const complete = () => agent.post(`/api/uploads/videos/${start.body.assetId}/complete`).set(H).send({ durationSec: 5 });
    expect((await complete()).body.error.code).toBe("invalid"); // nothing uploaded yet

    const text = Buffer.alloc(100, "x");
    await agent.put(start.body.uploadUrl).set(H).set("Content-Type", "video/mp4").send(text);
    const res = await complete();
    expect([res.status, res.body.error.code]).toEqual([422, "invalid"]);
    const row = await prisma.asset.findUniqueOrThrow({ where: { id: start.body.assetId } });
    expect([row.status, existsSync(assetPath(row.storageKey))]).toEqual(["pending", false]); // the fake file was thrown away
  });
});

describe("streaming", () => {
  /** A published course with a preview lesson (asset 1) and a paid lesson (asset 2). */
  async function course() {
    const t = await newInstructor();
    const bytes = fakeMp4(1000);
    const a1 = (await uploadVideo(t.agent, bytes)).assetId;
    const a2 = (await uploadVideo(t.agent, bytes)).assetId;
    const res = await t.agent.post("/api/instructor/courses").set(H).send(draft(t.instructorId, [lesson(`p-${uid()}`, a1, true), lesson(`l-${uid()}`, a2, false)]));
    expect(res.status).toBe(201);
    return { ...t, a1, a2, bytes, slug: res.body.slug as string };
  }
  const play = (agent: { get: typeof request.agent.prototype.get }, assetId: string, range?: string) => {
    const r = agent.get(`/api/assets/${assetId}/stream`).buffer(true).parse(binary as never);
    return range ? r.set("Range", range) : r;
  };

  it("serves the whole file with its type, and supports byte ranges", async () => {
    const c = await course();
    const full = await play(c.agent, c.a1);
    expect([full.status, full.headers["content-type"], full.headers["accept-ranges"], full.headers["content-length"]]).toEqual([200, "video/mp4", "bytes", "1000"]);
    expect((full.body as Buffer).equals(c.bytes)).toBe(true);

    const part = await play(c.agent, c.a1, "bytes=10-99");
    expect([part.status, part.headers["content-range"], part.headers["content-length"]]).toEqual([206, "bytes 10-99/1000", "90"]);
    expect((part.body as Buffer).equals(c.bytes.subarray(10, 100))).toBe(true);

    const tail = await play(c.agent, c.a1, "bytes=-100");
    expect([tail.status, tail.headers["content-range"]]).toEqual([206, "bytes 900-999/1000"]);
    expect((tail.body as Buffer).equals(c.bytes.subarray(900))).toBe(true);

    const open = await play(c.agent, c.a1, "bytes=990-");
    expect([open.status, open.headers["content-range"]]).toEqual([206, "bytes 990-999/1000"]);
    expect((await play(c.agent, c.a1, "bytes=5000-6000")).status).toBe(416);
  });

  it("who may play what", async () => {
    const c = await course();
    const guest = request.agent(app);
    const stranger = await agentFor(app, (await createUser()).email);
    const enrolled = await createUser();
    await prisma.enrollment.create({ data: { userId: enrolled.id, courseSlug: c.slug } });
    const admin = await agentFor(app, (await createUser({ role: "admin" })).email);
    const otherInstructor = (await newInstructor()).agent;
    const status = async (a: { get: typeof request.agent.prototype.get }, id: string) => (await play(a, id)).status;

    // the free preview lesson (and the course preview video): anyone
    for (const a of [guest, stranger, otherInstructor]) expect(await status(a, c.a1)).toBe(200);
    // a paid lesson: enrolled learners, the owner and admins only
    expect(await status(guest, c.a2)).toBe(404);
    expect(await status(stranger, c.a2)).toBe(404);
    expect(await status(otherInstructor, c.a2)).toBe(404);
    for (const a of [await agentFor(app, enrolled.email), c.agent, admin]) expect(await status(a, c.a2)).toBe(200);

    // an unpublished course is not public even for its preview; enrolled learners keep access after a soft delete
    await prisma.course.update({ where: { slug: c.slug }, data: { status: "draft" } });
    expect(await status(guest, c.a1)).toBe(404);
    expect(await status(await agentFor(app, enrolled.email), c.a1)).toBe(200);
    await prisma.course.update({ where: { slug: c.slug }, data: { status: "published", deletedAt: new Date() } });
    expect(await status(guest, c.a1)).toBe(404);
    expect(await status(await agentFor(app, enrolled.email), c.a2)).toBe(200);
  });

  it("a video that is not finished, or does not exist, is 404 even for its owner", async () => {
    const { agent } = await newInstructor();
    const start = await agent.post("/api/uploads/videos").set(H).send({ fileName: "a.mp4", mimeType: "video/mp4", sizeBytes: 100 });
    expect((await play(agent, start.body.assetId)).status).toBe(404);
    expect((await play(agent, randomUUID())).status).toBe(404);
  });

  it("an admin acting as the owner can play it", async () => {
    const c = await course();
    const admin = await createUser({ role: "admin" });
    const agent = await agentFor(app, admin.email);
    await prisma.session.updateMany({ where: { userId: admin.id }, data: { actingAsUserId: c.user.id } });
    expect((await play(agent, c.a2)).status).toBe(200);
  });
});

describe("cleanup", () => {
  it("a video removed from a course is deleted (row and file); one still used elsewhere is kept", async () => {
    const t = await newInstructor();
    const bytes = fakeMp4(300);
    const [keep, drop, shared] = [(await uploadVideo(t.agent, bytes)).assetId, (await uploadVideo(t.agent, bytes)).assetId, (await uploadVideo(t.agent, bytes)).assetId];
    const l = (id: string, asset: string, preview = false) => lesson(`${id}-${uid()}`, asset, preview);
    const d = draft(t.instructorId, [l("a", keep, true), l("b", drop), l("c", shared)]);
    const created = (await t.agent.post("/api/instructor/courses").set(H).send(d)).body;
    // a second course also uses the shared video
    await t.agent.post("/api/instructor/courses").set(H).send(draft(t.instructorId, [l("x", shared, true)]));

    const keys = async (id: string) => (await prisma.asset.findUniqueOrThrow({ where: { id } })).storageKey;
    const [keepKey, dropKey, sharedKey] = [await keys(keep), await keys(drop), await keys(shared)];
    const edited = { ...d, slug: created.slug, sections: [{ ...d.sections[0]!, lessons: [d.sections[0]!.lessons[0]!] }] }; // keeps only the first lesson
    expect((await t.agent.put(`/api/instructor/courses/${created.slug}`).set(H).send(edited)).status).toBe(200);

    expect(await prisma.asset.findUnique({ where: { id: drop } })).toBeNull();
    expect(existsSync(assetPath(dropKey))).toBe(false);
    expect(await prisma.asset.findUnique({ where: { id: keep } })).not.toBeNull();
    expect(existsSync(assetPath(keepKey))).toBe(true);
    expect(await prisma.asset.findUnique({ where: { id: shared } })).not.toBeNull(); // still used by the other course
    expect(existsSync(assetPath(sharedKey))).toBe(true);
  });

  it("a soft-deleted course keeps its videos", async () => {
    const t = await newInstructor();
    const a = (await uploadVideo(t.agent, fakeMp4(200))).assetId;
    const created = (await t.agent.post("/api/instructor/courses").set(H).send(draft(t.instructorId, [lesson(`z-${uid()}`, a, true)]))).body;
    await t.agent.delete(`/api/instructor/courses/${created.slug}`).set(H);
    expect(await prisma.asset.findUnique({ where: { id: a } })).not.toBeNull();
  });

  it("the hourly purge removes unfinished uploads older than a day (row and partial file), and nothing else", async () => {
    const { user } = await newInstructor();
    const make = async (status: string, ageDays: number) => {
      const id = randomUUID();
      const storageKey = `videos/${id}.mp4`;
      await prisma.asset.create({ data: { id, ownerUserId: user.id, mimeType: "video/mp4", sizeBytes: 10, storageKey, status, createdAt: new Date(Date.now() - ageDays * 86_400_000) } });
      await mkdir(storageRoot() + "/videos", { recursive: true });
      await writeFile(`${assetPath(storageKey)}.part`, "partial");
      return { id, storageKey };
    };
    const [oldPending, freshPending, oldReady] = [await make("pending", 2), await make("pending", 0), await make("ready", 2)];
    await purgeExpired();
    expect(await prisma.asset.findUnique({ where: { id: oldPending.id } })).toBeNull();
    expect(existsSync(`${assetPath(oldPending.storageKey)}.part`)).toBe(false);
    expect(await prisma.asset.findUnique({ where: { id: freshPending.id } })).not.toBeNull();
    expect(await prisma.asset.findUnique({ where: { id: oldReady.id } })).not.toBeNull();
  });
});
