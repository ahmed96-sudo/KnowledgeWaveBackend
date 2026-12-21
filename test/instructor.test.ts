// Needs the test database (docker compose up).
import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { courseSearchColumns } from "../src/catalog/search-columns.js";
import type { Draft } from "../src/instructor/draft.js";
import type { Localized } from "../src/lib/localized.js";
import { prisma } from "../src/lib/prisma.js";
import { CourseSchema } from "../src/schemas/course.js";
import { seedAll } from "../src/seed.js";
import { resetDb } from "./helpers/db.js";
import { H, agentFor, createUser } from "./helpers/users.js";

const app = createApp();
let counter = 0;
const uid = () => `${Date.now().toString(36)}${counter++}`;

beforeAll(async () => {
  await resetDb();
  await seedAll();
}, 60_000);
afterAll(() => prisma.$disconnect());

/** A brand new instructor (profile + account) so every test starts from a clean slate. */
async function newInstructor() {
  const instructorId = `inst-${uid()}`;
  const name = `Zorg${uid()}`; // unique, so a search for it finds only this instructor's courses
  await prisma.instructor.create({ data: { id: instructorId, name: { en: name, ar: "اسم" }, headline: { en: "H", ar: "ع" }, bio: { en: "B", ar: "ن" } } });
  const user = await createUser({ role: "instructor", name });
  await prisma.user.update({ where: { id: user.id }, data: { instructorId } });
  return { user, instructorId, name, agent: await agentFor(app, user.email) };
}
type Agent = Awaited<ReturnType<typeof newInstructor>>["agent"];

const yt = "dQw4w9WgXcQ";
const lesson = (id: string, over: object = {}) => ({ id, title: { en: `Lesson ${id}`, ar: "" }, durationSec: 120, video: { type: "youtube" as const, id: yt }, preview: false, ...over });
function makeDraft(instructorId: string, over: Partial<Draft> = {}): Draft {
  const n = uid();
  return {
    instructorId,
    title: { en: `Course ${n}`, ar: "" },
    subtitle: { en: "A subtitle", ar: "" },
    description: { en: "A description that is long enough.", ar: "" },
    category: "development",
    level: "beginner",
    language: "en",
    price: 10,
    tags: ["web"],
    outcomes: [{ en: "Learn things", ar: "" }],
    requirements: [],
    sections: [{ id: `sec-${n}`, title: { en: "Intro", ar: "" }, lessons: [lesson(`l1-${n}`), lesson(`l2-${n}`)] }],
    quiz: [],
    status: "draft",
    ...over,
  };
}
const create = (agent: Agent, d: Draft, key?: string) => {
  const r = agent.post("/api/instructor/courses").set(H);
  return (key ? r.set("Idempotency-Key", key) : r).send(d);
};
const lessonsOf = (c: { sections: { lessons: { id: string }[] }[] }) => c.sections.flatMap((s) => s.lessons.map((l) => l.id));

describe("access", () => {
  it("guests 401, students 403, admins and instructors in", async () => {
    expect((await request(app).get("/api/instructor/courses")).status).toBe(401);
    const student = await agentFor(app, (await createUser()).email);
    expect((await student.get("/api/instructor/courses")).status).toBe(403);
    expect((await student.get("/api/instructor/dashboard")).status).toBe(403);
    const admin = await agentFor(app, (await createUser({ role: "admin" })).email);
    expect(await admin.get("/api/instructor/courses").then((r) => [r.status, r.body])).toEqual([200, []]); // an admin has no courses of their own
    const omar = await createUser({ role: "instructor" });
    await prisma.user.update({ where: { id: omar.id }, data: { instructorId: "omar-haddad" } });
    expect((await (await agentFor(app, omar.email)).get("/api/instructor/courses")).body).toHaveLength(2); // the seeded instructor's two courses
  });
});

describe("create", () => {
  it("creates a course from a draft: slug, ids, ordered sections and lessons, quiz for the owner", async () => {
    const { agent, instructorId, name } = await newInstructor();
    const quiz = [{ id: "q1", q: { en: "Q?", ar: "" }, options: [0, 1, 2, 3].map((n) => ({ en: `o${n}`, ar: "" })), answer: 2 }];
    const d = makeDraft(instructorId, { title: { en: "My First Course", ar: "" }, quiz });
    const res = await create(agent, d);
    expect(res.status).toBe(201);
    expect(CourseSchema.safeParse(res.body).success).toBe(true);
    expect(res.body).toMatchObject({ id: `c-${res.body.slug}`, instructorId, status: "draft", price: 10, rating: 0, students: 0, credit: { channel: name } });
    expect(res.body.slug).toMatch(/^my-first-course(-\d+)?$/);
    expect(res.body.quiz).toHaveLength(1);
    expect(res.body.sections[0].lessons.map((l: { preview: boolean }) => l.preview)).toEqual([true, false]);

    // the public view never has the answers; the owner's edit view does
    expect((await request(app).get(`/api/courses/${res.body.slug}`)).status).toBe(404); // still a draft
    expect((await agent.get(`/api/instructor/courses/${res.body.slug}`)).body.quiz[0].answer).toBe(2);
    expect(lessonsOf(res.body)).toEqual(lessonsOf({ sections: d.sections }));
  });

  it("slugs are unique: -2, -3...; an Arabic-only title becomes 'course'", async () => {
    const { agent, instructorId } = await newInstructor();
    const title = { en: `Same Title ${uid()}`, ar: "" };
    const a = await create(agent, makeDraft(instructorId, { title }));
    const b = await create(agent, makeDraft(instructorId, { title }));
    expect(b.body.slug).toBe(`${a.body.slug}-2`);
    const ar1 = await create(agent, makeDraft(instructorId, { title: { en: "", ar: "دورة عربية" } }));
    expect(ar1.body.slug).toMatch(/^course(-\d+)?$/);
    expect(ar1.body.title).toEqual({ en: "دورة عربية", ar: "دورة عربية" });
  });

  it("the stored search columns match courseSearchColumns, and only PUBLIC courses count for the instructor", async () => {
    const { agent, instructorId, name } = await newInstructor();
    const draft = await create(agent, makeDraft(instructorId));
    expect((await prisma.instructor.findUniqueOrThrow({ where: { id: instructorId } })).courses).toBe(0);
    const published = await create(agent, makeDraft(instructorId, { status: "published" }));
    expect((await prisma.instructor.findUniqueOrThrow({ where: { id: instructorId } })).courses).toBe(1);
    for (const slug of [draft.body.slug, published.body.slug]) {
      const row = await prisma.course.findUniqueOrThrow({ where: { slug } });
      const inst = await prisma.instructor.findUniqueOrThrow({ where: { id: instructorId } });
      expect({ searchText: row.searchText, searchMeta: row.searchMeta }).toEqual(courseSearchColumns({ title: row.title as Localized, subtitle: row.subtitle as Localized, tags: row.tags }, inst.name as Localized));
    }
    expect((await request(app).get(`/api/search?q=${encodeURIComponent(name)}`)).body.courses.map((c: { slug: string }) => c.slug)).toEqual([published.body.slug]); // findable by instructor name (the draft is not public)
  });

  it("validation errors come back as { step, key } details", async () => {
    const { agent, instructorId } = await newInstructor();
    const empty = await create(agent, makeDraft(instructorId, { title: { en: "", ar: "" }, sections: [] }));
    expect([empty.status, empty.body.error.code]).toEqual([422, "validation"]);
    expect(empty.body.error.details).toEqual(expect.arrayContaining([{ step: "basics", key: "title" }, { step: "curriculum", key: "noLessons" }]));

    const publish = await create(agent, makeDraft(instructorId, { status: "published", description: { en: "short", ar: "" } }));
    expect(publish.body.error.details).toEqual([{ step: "basics", key: "description" }]);
    expect((await create(agent, makeDraft(instructorId, { category: "no-such-category" }))).body.error.details).toEqual([{ step: "basics", key: "category" }]);
  });

  it("only for yourself, unless you are an admin; unknown instructors are refused", async () => {
    const a = await newInstructor();
    const b = await newInstructor();
    expect((await create(a.agent, makeDraft(b.instructorId))).status).toBe(403);
    const admin = await agentFor(app, (await createUser({ role: "admin" })).email);
    const res = await create(admin, makeDraft(b.instructorId));
    expect([res.status, res.body.instructorId]).toEqual([201, b.instructorId]);
    expect((await create(admin, makeDraft("nobody"))).status).toBe(422);
  });

  it("uploaded videos must be finished uploads of the instructor", async () => {
    const a = await newInstructor();
    const b = await newInstructor();
    const asset = (id: string, ownerUserId: string, status: string) => prisma.asset.create({ data: { id, ownerUserId, mimeType: "video/mp4", sizeBytes: 10, storageKey: id, status } });
    const ok = `asset-${uid()}`, pending = `asset-${uid()}`, foreign = `asset-${uid()}`;
    await asset(ok, a.user.id, "ready");
    await asset(pending, a.user.id, "pending");
    await asset(foreign, b.user.id, "ready");
    const withVideo = (assetId: string) => makeDraft(a.instructorId, { sections: [{ id: `s-${uid()}`, title: { en: "S", ar: "" }, lessons: [lesson(`up-${uid()}`, { video: { type: "upload", assetId, mimeType: "video/mp4" } })] }] });
    expect((await create(a.agent, withVideo(ok))).status).toBe(201);
    for (const id of [pending, foreign, "missing"]) expect((await create(a.agent, withVideo(id))).body.error.details, id).toEqual([{ step: "curriculum", key: "lessonVideo" }]);
    const admin = await agentFor(app, (await createUser({ role: "admin" })).email);
    expect((await create(admin, withVideo(foreign))).status).toBe(201); // an admin may use anyone's finished upload
  });

  it("a repeated create with the same Idempotency-Key makes one course", async () => {
    const { agent, instructorId } = await newInstructor();
    const d = makeDraft(instructorId);
    const key = randomUUID();
    const [a, b] = [await create(agent, d, key), await create(agent, d, key)];
    expect(b.body.slug).toBe(a.body.slug);
    expect(b.headers["idempotent-replay"]).toBe("true");
    expect(await prisma.course.count({ where: { instructorId } })).toBe(1);
  });

  it("accepts a big payload (poster images of uploaded videos): the course-save body limit is 10 MB", async () => {
    const { agent, instructorId } = await newInstructor();
    const poster = `data:image/jpeg;base64,${"A".repeat(250_000)}`;
    const lessons = Array.from({ length: 6 }, (_, i) => lesson(`big-${uid()}-${i}`, { thumbnail: poster }));
    const res = await create(agent, makeDraft(instructorId, { sections: [{ id: `s-${uid()}`, title: { en: "S", ar: "" }, lessons }] }));
    expect(res.status).toBe(201);
  });
});

describe("update, status and delete", () => {
  it("PUT keeps the slug and the statistics, replaces the content, removes dropped lessons (and their progress)", async () => {
    const { agent, instructorId } = await newInstructor();
    const d = makeDraft(instructorId);
    const created = (await create(agent, d)).body;
    await prisma.course.update({ where: { slug: created.slug }, data: { rating: 4.5, ratingCount: 7, students: 33, featured: true } });
    const learner = await createUser();
    const [keep, drop] = lessonsOf(created);
    await prisma.lessonProgress.createMany({ data: [keep!, drop!].map((lessonId) => ({ userId: learner.id, lessonId, completed: true })) });

    const edited: Draft = { ...d, slug: "ignored-slug", title: { en: "Renamed course", ar: "" }, price: 25, sections: [{ id: d.sections[0]!.id, title: { en: "Intro", ar: "" }, lessons: [d.sections[0]!.lessons[0]!] }] };
    const res = await agent.put(`/api/instructor/courses/${created.slug}`).set(H).send(edited);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ slug: created.slug, id: created.id, title: { en: "Renamed course" }, price: 25, rating: 4.5, ratingCount: 7, students: 33, featured: true });
    expect(lessonsOf(res.body)).toEqual([keep]);
    expect((await prisma.lessonProgress.findMany({ where: { userId: learner.id } })).map((p) => p.lessonId)).toEqual([keep]); // the removed lesson's progress went with it
    const row = await prisma.course.findUniqueOrThrow({ where: { slug: created.slug } });
    expect(row.searchText).toContain("renamed course");
  });

  it("nobody else can edit, read for edit, change the status of, or delete it; unknown slugs are 404", async () => {
    const a = await newInstructor();
    const b = await newInstructor();
    const { slug } = (await create(a.agent, makeDraft(a.instructorId))).body;
    expect((await b.agent.get(`/api/instructor/courses/${slug}`)).status).toBe(403);
    expect((await b.agent.put(`/api/instructor/courses/${slug}`).set(H).send(makeDraft(b.instructorId))).status).toBe(403);
    expect((await b.agent.patch(`/api/instructor/courses/${slug}/status`).set(H).send({ status: "published" })).status).toBe(403);
    expect((await b.agent.delete(`/api/instructor/courses/${slug}`).set(H)).status).toBe(403);
    expect((await a.agent.get("/api/instructor/courses/nope")).status).toBe(404);
    const admin = await agentFor(app, (await createUser({ role: "admin" })).email);
    expect((await admin.get(`/api/instructor/courses/${slug}`)).status).toBe(200);
  });

  it("an instructor cannot move a course to another instructor; lesson ids of other courses are refused", async () => {
    const a = await newInstructor();
    const b = await newInstructor();
    const first = (await create(a.agent, makeDraft(a.instructorId))).body;
    expect((await a.agent.put(`/api/instructor/courses/${first.slug}`).set(H).send(makeDraft(b.instructorId))).status).toBe(403);
    const stolen = makeDraft(a.instructorId, { sections: [{ id: `s-${uid()}`, title: { en: "S", ar: "" }, lessons: [lesson(lessonsOf(first)[0]!)] }] });
    const res = await create(a.agent, stolen);
    expect([res.status, res.body.error.code]).toEqual([422, "invalid"]);
  });

  it("status changes publish and hide the course and keep the public course counter right", async () => {
    const { agent, instructorId } = await newInstructor();
    const { slug } = (await create(agent, makeDraft(instructorId))).body;
    const count = async () => (await prisma.instructor.findUniqueOrThrow({ where: { id: instructorId } })).courses;
    expect(await count()).toBe(0);

    const pub = await agent.patch(`/api/instructor/courses/${slug}/status`).set(H).send({ status: "published" });
    expect([pub.status, pub.body.status, pub.body.updatedAt]).toEqual([200, "published", new Date().toISOString().slice(0, 10)]);
    expect([(await request(app).get(`/api/courses/${slug}`)).status, await count()]).toEqual([200, 1]);

    await agent.patch(`/api/instructor/courses/${slug}/status`).set(H).send({ status: "archived" });
    expect([(await request(app).get(`/api/courses/${slug}`)).status, await count()]).toEqual([404, 0]);
    expect((await agent.patch(`/api/instructor/courses/${slug}/status`).set(H).send({ status: "nope" })).status).toBe(422);
  });

  it("delete is a soft delete: gone for everyone but enrolled learners; the counter drops", async () => {
    const { agent, instructorId } = await newInstructor();
    const { slug } = (await create(agent, makeDraft(instructorId, { status: "published" }))).body;
    const learner = await createUser();
    await prisma.enrollment.create({ data: { userId: learner.id, courseSlug: slug } });

    expect((await agent.delete(`/api/instructor/courses/${slug}`).set(H)).status).toBe(204);
    expect((await agent.get("/api/instructor/courses")).body).toEqual([]);
    expect((await agent.get(`/api/instructor/courses/${slug}`)).status).toBe(404);
    expect((await request(app).get(`/api/courses/${slug}`)).status).toBe(404);
    expect((await (await agentFor(app, learner.email)).get(`/api/courses/${slug}`)).status).toBe(200); // enrolled learners keep access
    expect((await prisma.course.findUniqueOrThrow({ where: { slug } })).deletedAt).not.toBeNull();
    expect((await prisma.instructor.findUniqueOrThrow({ where: { id: instructorId } })).courses).toBe(0);
  });
});

/** An instructor with one published course, two enrolled learners and some sales, reviews and questions. */
async function scenario() {
  const t = await newInstructor();
  const course = (await create(t.agent, makeDraft(t.instructorId, { status: "published", price: 50 }))).body;
  const draft = (await create(t.agent, makeDraft(t.instructorId))).body;
  const a = await createUser({ name: "Learner A" });
  const b = await createUser({ name: "Learner B" });
  const day = (n: number) => new Date(Date.now() - n * 86_400_000);
  await prisma.enrollment.createMany({ data: [{ userId: a.id, courseSlug: course.slug, enrolledAt: new Date() }, { userId: b.id, courseSlug: course.slug, enrolledAt: day(2) }] });
  const item = { courseSlug: course.slug, title: course.title, priceCents: 5000 };
  const order = (id: string, userId: string, status: "paid" | "refunded", createdAt: Date) =>
    prisma.order.create({ data: { id, userId, status, createdAt, subtotalCents: 5000, discountCents: 0, totalCents: 5000, cardBrand: "visa", cardLast4: "4242", items: { create: [item] } } });
  await order(`KW-${uid()}`, a.id, "paid", new Date());
  await order(`KW-${uid()}`, b.id, "refunded", new Date());
  await order(`KW-${uid()}`, b.id, "paid", day(40));
  await prisma.course.update({ where: { slug: course.slug }, data: { rating: 4, ratingCount: 10 } });
  const row = await prisma.course.findUniqueOrThrow({ where: { slug: course.slug } });
  await prisma.review.createMany({
    data: [
      { id: `r-${uid()}`, courseId: row.id, userId: a.id, author: { en: "x", ar: "x" }, rating: 5, comment: { en: "Great", ar: "Great" }, date: "2026-02-01" },
      { id: `r-${uid()}`, courseId: row.id, userId: b.id, author: { en: "x", ar: "x" }, rating: 3, comment: { en: "Okay", ar: "Okay" }, date: "2026-01-01" },
    ],
  });
  return { ...t, course, draft, a, b, day };
}

describe("dashboard", () => {
  it("shows real numbers: students, revenue after the 15% fee, rating, counts, series, top, reviews", async () => {
    const s = await scenario();
    const d = (await s.agent.get("/api/instructor/dashboard")).body;
    expect(d.totals).toEqual({ students: 2, revenue30: 42.5, rating: 4, published: 1, drafts: 1 }); // refunded and 40-day-old sales do not count
    expect(d.courses.map((c: { slug: string }) => c.slug).sort()).toEqual([s.course.slug, s.draft.slug].sort());
    expect(d.courses.some((c: object) => "quiz" in c)).toBe(false);

    expect(d.series).toHaveLength(30);
    const today = new Date().toISOString().slice(0, 10);
    expect(d.series.at(-1)).toMatchObject({ day: today, enrollments: 1, revenue: 42.5 });
    expect(d.series.at(-3).enrollments).toBe(1); // two days ago
    expect(d.top.map((t: { course: { slug: string } }) => t.course.slug)).toEqual([s.course.slug, s.draft.slug]); // best revenue first
    expect(d.top[0]).toMatchObject({ students: 2, revenue30: 42.5 });
    expect(d.top[1]).toMatchObject({ students: 0, revenue30: 0 });
    expect(d.recentReviews.map((r: { date: string }) => r.date)).toEqual(["2026-02-01", "2026-01-01"]);
    expect(d.recentReviews[0]).toMatchObject({ slug: s.course.slug, courseTitle: s.course.title, rating: 5 });
  });

  it("counts open questions: no instructor/admin reply and not resolved", async () => {
    const s = await scenario();
    const mk = (text: string, over: object = {}) => prisma.qaThread.create({ data: { id: `qa-${uid()}`, courseSlug: s.course.slug, lessonId: lessonsOf(s.course)[0]!, author: "L", text, ...over } });
    await mk("unanswered");
    const studentOnly = await mk("student reply only");
    await prisma.qaReply.create({ data: { id: `qar-${uid()}`, threadId: studentOnly.id, author: "L", role: "student", text: "me too" } });
    const answered = await mk("answered");
    await prisma.qaReply.create({ data: { id: `qar-${uid()}`, threadId: answered.id, author: "I", role: "instructor", text: "here" } });
    await mk("resolved", { resolved: true });
    expect((await s.agent.get("/api/instructor/dashboard")).body.openQuestions).toBe(2);
  });

  it("an instructor with no courses sees zeros; an admin sees an empty dashboard", async () => {
    const { agent } = await newInstructor();
    const d = (await agent.get("/api/instructor/dashboard")).body;
    expect(d.totals).toEqual({ students: 0, revenue30: 0, rating: 0, published: 0, drafts: 0 });
    expect([d.courses, d.top, d.recentReviews, d.openQuestions, d.series.length]).toEqual([[], [], [], 0, 30]);
  });
});

describe("students and analytics", () => {
  it("lists real learners with progress and last activity", async () => {
    const s = await scenario();
    const lessons = lessonsOf(s.course);
    await prisma.lessonProgress.create({ data: { userId: s.a.id, lessonId: lessons[0]!, completed: true } });
    await prisma.activityDay.create({ data: { userId: s.a.id, day: "2026-03-05", seconds: 90 } });
    const gone = await createUser({ deletedAt: new Date() });
    await prisma.enrollment.create({ data: { userId: gone.id, courseSlug: s.course.slug } });

    const rows = (await s.agent.get("/api/instructor/students")).body;
    expect(rows).toHaveLength(2); // the deleted account is left out
    const a = rows.find((r: { name: string }) => r.name === "Learner A");
    const b = rows.find((r: { name: string }) => r.name === "Learner B");
    expect(a).toEqual({ id: `${s.a.id}:${s.course.slug}`, name: "Learner A", email: s.a.email, course: s.course.slug, courseTitle: s.course.title, progress: 50, lastActive: "2026-03-05", real: true });
    expect([b.progress, b.lastActive]).toEqual([0, s.day(2).toISOString().slice(0, 10)]);
  });

  it("per-course analytics: completion per lesson, rating counts, students, 90-day series", async () => {
    const s = await scenario();
    const [l1] = lessonsOf(s.course);
    await prisma.lessonProgress.create({ data: { userId: s.a.id, lessonId: l1!, completed: true } });
    const res = await s.agent.get(`/api/instructor/courses/${s.course.slug}/analytics`);
    expect(res.status).toBe(200);
    expect(res.body.students).toBe(2);
    expect(res.body.completion).toEqual([{ lessonId: l1, percent: 50, title: expect.any(Object) }, { lessonId: lessonsOf(s.course)[1], percent: 0, title: expect.any(Object) }]);
    expect(res.body.ratings).toEqual([{ stars: 5, count: 1 }, { stars: 4, count: 0 }, { stars: 3, count: 1 }, { stars: 2, count: 0 }, { stars: 1, count: 0 }]);
    expect(res.body.series).toHaveLength(90);
    expect(res.body.series.at(-1)).toMatchObject({ enrollments: 1, revenue: 42.5 });
    expect(res.body.course.slug).toBe(s.course.slug);

    const other = await newInstructor();
    expect((await other.agent.get(`/api/instructor/courses/${s.course.slug}/analytics`)).status).toBe(403);
  });
});

describe("questions of my courses", () => {
  it("lists them newest first with the course and lesson titles; replying and resolving work for the owner only", async () => {
    const s = await scenario();
    const lessonId = lessonsOf(s.course)[0]!;
    const older = await prisma.qaThread.create({ data: { id: `qa-${uid()}`, courseSlug: s.course.slug, lessonId, author: "A", text: "older", at: s.day(1) } });
    const newer = await prisma.qaThread.create({ data: { id: `qa-${uid()}`, courseSlug: s.course.slug, lessonId, author: "B", text: "newer" } });

    const list = (await s.agent.get("/api/instructor/questions")).body;
    expect(list.map((t: { id: string }) => t.id)).toEqual([newer.id, older.id]);
    expect(list[0]).toMatchObject({ courseTitle: s.course.title, lessonTitle: { en: expect.stringContaining("Lesson") }, resolved: false, replies: [] });

    const reply = await s.agent.post(`/api/instructor/questions/${newer.id}/replies`).set(H).send({ text: "  Here you go  " });
    expect([reply.status, reply.body.role, reply.body.text, reply.body.author]).toEqual([201, "instructor", "Here you go", s.name]);
    expect((await s.agent.patch(`/api/instructor/questions/${newer.id}`).set(H).send({ resolved: true })).status).toBe(204);
    expect((await s.agent.get("/api/instructor/questions")).body[0]).toMatchObject({ resolved: true, replies: [{ role: "instructor" }] });

    const other = await newInstructor();
    expect((await other.agent.post(`/api/instructor/questions/${newer.id}/replies`).set(H).send({ text: "hi" })).status).toBe(403);
    expect((await other.agent.patch(`/api/instructor/questions/${newer.id}`).set(H).send({ resolved: false })).status).toBe(403);
    expect((await s.agent.post("/api/instructor/questions/nope/replies").set(H).send({ text: "hi" })).status).toBe(404);
    const admin = await agentFor(app, (await createUser({ role: "admin", name: "The Admin" })).email);
    expect((await admin.post(`/api/instructor/questions/${older.id}/replies`).set(H).send({ text: "Admin here" })).body.role).toBe("admin");
  });
});

describe("acting as", () => {
  it("an admin acting as an instructor works with that instructor's courses; acting as a student is refused", async () => {
    const s = await scenario();
    const admin = await createUser({ role: "admin" });
    const agent = await agentFor(app, admin.email);
    await prisma.session.updateMany({ where: { userId: admin.id }, data: { actingAsUserId: s.user.id } });
    expect((await agent.get("/api/instructor/courses")).body).toHaveLength(2);
    expect((await agent.get("/api/instructor/dashboard")).body.totals.students).toBe(2);

    await prisma.session.updateMany({ where: { userId: admin.id }, data: { actingAsUserId: (await createUser()).id } });
    expect((await agent.get("/api/instructor/courses")).status).toBe(403);
  });
});
