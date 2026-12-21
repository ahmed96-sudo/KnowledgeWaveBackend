// Needs the test database (docker compose up). Mail is mocked: nothing is sent to Mailpit.
import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { prisma } from "../src/lib/prisma.js";
import { seedAll } from "../src/seed.js";
import { resetDb } from "./helpers/db.js";
import { H, agentFor, cookie, createUser } from "./helpers/users.js";

vi.mock("../src/lib/mail.js", () => ({ sendMail: vi.fn(async () => {}) }));

const app = createApp();
const JS = "javascript-complete-guide"; // $49.99
const PY = "python-for-beginners"; // $29.99
const FREE = "graphic-design-essentials";
const CARD = { name: "Amira Student", email: "amira@example.com", number: "4242 4242 4242 4242", expiry: "12/40", cvc: "123" };

type Agent = Awaited<ReturnType<typeof agentFor>>;
let adminUser: Awaited<ReturnType<typeof createUser>>;
let admin: Agent;

beforeAll(async () => {
  await resetDb();
  await seedAll();
  adminUser = await createUser({ role: "admin", name: "Root Admin" });
  admin = await agentFor(app, adminUser.email);
}, 60_000);
afterAll(() => prisma.$disconnect());

async function learner(over: Parameters<typeof createUser>[0] = {}) {
  const user = await createUser(over);
  return { user, agent: await agentFor(app, user.email) };
}
const entries = async () => (await admin.get("/api/admin/audit")).body as Entry[];
const latest = async () => (await entries())[0]!;
const byId = async (id: string) => (await entries()).find((e) => e.id === id)!;
type Entry = { id: string; action: string; entity: string; summary: string; table: string; key: string; before: any; after: any; revertedBy?: string; revertOf?: string; actorId: string; actingAs?: { id: string; name: string } };
const revert = (id: string, body?: object) => admin.post(`/api/admin/audit/${id}/revert`).set(H).send(body ?? {});
const learning = async (id: string) => (await admin.get(`/api/admin/users/${id}/learning`)).body;
const students = async (slug: string) => (await prisma.course.findUniqueOrThrow({ where: { slug } })).students;
const firstLesson = async (slug: string) => (await prisma.lesson.findFirstOrThrow({ where: { section: { course: { slug } } }, orderBy: [{ section: { position: "asc" } }, { position: "asc" }] })).id;
const buy = (agent: Agent, slugs: string[], key = randomUUID()) => agent.post("/api/me/orders").set(H).set("Idempotency-Key", key).send({ slugs, card: CARD });

describe("revert: the rules", () => {
  it("only a real admin; an unknown entry is invalid", async () => {
    const s = await learner();
    expect((await s.agent.post("/api/admin/audit/x/revert").set(H).send({})).status).toBe(403);
    const res = await revert("no-such-entry");
    expect([res.status, res.body.error.code]).toEqual([422, "invalid"]);
  });

  it("writes a `revert` entry with before/after swapped, marks the original, and cannot be done twice; reverting the revert is redo", async () => {
    const s = await learner({ name: "Bea Ban" });
    await admin.post(`/api/admin/users/${s.user.id}/ban`).set(H);
    const ban = await latest();

    const rev = await revert(ban.id);
    expect(rev.status).toBe(200);
    expect(rev.body).toMatchObject({ action: "revert", revertOf: ban.id, table: "accounts", key: s.user.id, summary: ban.summary, actorId: adminUser.id, before: ban.after, after: ban.before });
    expect((await byId(ban.id)).revertedBy).toBe(rev.body.id);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: s.user.id } })).bannedAt).toBeNull();
    expect((await revert(ban.id)).body.error.code).toBe("invalid"); // already reverted

    const redo = await revert(rev.body.id);
    expect(redo.status).toBe(200);
    expect(redo.body).toMatchObject({ action: "revert", revertOf: rev.body.id, before: ban.before, after: ban.after });
    expect((await prisma.user.findUniqueOrThrow({ where: { id: s.user.id } })).bannedAt).not.toBeNull();
  });

  it("conflict (409) when the data changed since, unless force; two simultaneous reverts: one wins", async () => {
    await admin.post("/api/admin/coupons").set(H).send({ code: "REV10", percent: 10, active: true });
    await admin.put("/api/admin/coupons/REV10").set(H).send({ code: "REV10", percent: 20, active: true });
    const first = await latest();
    await admin.put("/api/admin/coupons/REV10").set(H).send({ code: "REV10", percent: 30, active: true });

    const res = await revert(first.id);
    expect([res.status, res.body.error.code]).toEqual([409, "conflict"]);
    expect((await prisma.coupon.findUniqueOrThrow({ where: { code: "REV10" } })).percent).toBe(30); // untouched
    expect((await byId(first.id)).revertedBy).toBeUndefined();

    expect((await revert(first.id, { force: true })).status).toBe(200);
    expect((await prisma.coupon.findUniqueOrThrow({ where: { code: "REV10" } })).percent).toBe(10);

    await admin.put("/api/admin/coupons/REV10").set(H).send({ code: "REV10", percent: 40, active: true });
    const last = await latest();
    const [a, b] = await Promise.all([revert(last.id), revert(last.id)]);
    expect([a.status, b.status].sort()).toEqual([200, 422]);
  });
});

describe("revert: every table", () => {
  it("categories: update, create (null before = delete), and redo", async () => {
    const cat = (name: string) => ({ slug: "revcat", name: { en: name, ar: "ع" }, description: { en: "d", ar: "و" }, icon: "Bot" });
    await admin.post("/api/admin/categories").set(H).send(cat("First"));
    const created = await latest();
    await admin.put("/api/admin/categories/revcat").set(H).send(cat("Second"));
    const updated = await latest();

    expect((await revert(updated.id)).status).toBe(200);
    expect((await prisma.category.findUniqueOrThrow({ where: { slug: "revcat" } })).name).toEqual({ en: "First", ar: "ع" });
    const undoCreate = await revert(created.id); // the state is exactly what the create left: allowed
    expect(undoCreate.status).toBe(200);
    expect(undoCreate.body.after).toBeNull();
    expect(await prisma.category.findUnique({ where: { slug: "revcat" } })).toBeNull();
    expect((await revert(undoCreate.body.id)).status).toBe(200); // redo
    expect((await prisma.category.findUniqueOrThrow({ where: { slug: "revcat" } })).name).toEqual({ en: "First", ar: "ع" });
  });

  it("coupons: a create reverts to nothing, a soft delete reverts to restored", async () => {
    await admin.post("/api/admin/coupons").set(H).send({ code: "TEMP5", percent: 5, active: true });
    const created = await latest();
    await admin.delete("/api/admin/coupons/TEMP5").set(H);
    const deleted = await latest();
    expect((await revert(deleted.id)).status).toBe(200);
    expect((await prisma.coupon.findUniqueOrThrow({ where: { code: "TEMP5" } })).deletedAt).toBeNull();
    expect((await revert(created.id)).status).toBe(200);
    expect(await prisma.coupon.findUnique({ where: { code: "TEMP5" } })).toBeNull();
  });

  it("hidden reviews: hide, revert shows it again, redo hides it", async () => {
    const s = await learner({ name: "Hana Hidden" });
    await admin.post(`/api/admin/users/${s.user.id}/enrollments`).set(H).send({ slug: PY });
    await s.agent.put(`/api/me/reviews/${PY}`).set(H).send({ rating: 4, comment: "ok" });
    const review = await prisma.review.findFirstOrThrow({ where: { userId: s.user.id } });
    await admin.post(`/api/admin/reviews/${review.id}/hide`).set(H);
    const hide = await latest();

    const rev = await revert(hide.id);
    expect(rev.status).toBe(200);
    expect((await prisma.review.findUniqueOrThrow({ where: { id: review.id } })).hiddenAt).toBeNull();
    expect(rev.body).toMatchObject({ before: true, after: null });
    expect((await revert(rev.body.id)).status).toBe(200);
    expect((await prisma.review.findUniqueOrThrow({ where: { id: review.id } })).hiddenAt).not.toBeNull();
  });

  it("instructors and accounts: a profile that an account still uses cannot be removed (409) until the account is reverted", async () => {
    const s = await learner({ name: "Pia Profile" });
    await admin.patch(`/api/admin/users/${s.user.id}`).set(H).send({ name: "Pia Profile", email: s.user.email, role: "instructor" });
    const [account, profile] = await entries();
    expect([account!.table, profile!.table]).toEqual(["accounts", "instructors"]);

    const blocked = await revert(profile!.id);
    expect([blocked.status, blocked.body.error.code]).toEqual([409, "conflict"]);
    expect(await prisma.instructor.findUnique({ where: { id: "pia-profile" } })).not.toBeNull();

    expect((await revert(account!.id)).status).toBe(200);
    expect(await prisma.user.findUniqueOrThrow({ where: { id: s.user.id } })).toMatchObject({ role: "student", instructorId: null });
    expect((await revert(profile!.id)).status).toBe(200);
    expect(await prisma.instructor.findUnique({ where: { id: "pia-profile" } })).toBeNull();
  });

  it("courses: create, edit and soft delete by an admin, all revertible", async () => {
    await prisma.instructor.create({ data: { id: "rev-instructor", name: { en: "Rev", ar: "ر" }, headline: { en: "H", ar: "ع" }, bio: { en: "B", ar: "ن" } } });
    const draft = (price: number) => ({
      instructorId: "rev-instructor", title: { en: "Revert Me", ar: "" }, subtitle: { en: "Sub", ar: "" }, description: { en: "A description that is long enough.", ar: "" },
      category: "development", level: "beginner", language: "en", price, tags: ["web"], outcomes: [{ en: "Learn", ar: "" }], requirements: [],
      sections: [{ id: "sec-rev-1", title: { en: "Intro", ar: "" }, lessons: [{ id: "les-rev-1", title: { en: "One", ar: "" }, durationSec: 60, video: { type: "youtube", id: "dQw4w9WgXcQ" }, preview: false }] }],
      quiz: [], status: "published",
    });
    const created = await admin.post("/api/instructor/courses").set(H).send(draft(10));
    expect(created.status).toBe(201);
    const slug = created.body.slug as string;
    const createEntry = await latest();
    expect(createEntry).toMatchObject({ action: "create", before: null, table: "courses", key: slug });
    expect((await prisma.instructor.findUniqueOrThrow({ where: { id: "rev-instructor" } })).courses).toBe(1);

    await admin.put(`/api/instructor/courses/${slug}`).set(H).send(draft(25));
    const edit = await latest();
    expect([edit.before.price, edit.after.price]).toEqual([10, 25]);
    expect((await revert(edit.id)).status).toBe(200);
    expect((await prisma.course.findUniqueOrThrow({ where: { slug } })).priceCents).toBe(1000);
    expect(await prisma.lesson.count({ where: { id: "les-rev-1" } })).toBe(1);

    await admin.delete(`/api/instructor/courses/${slug}`).set(H);
    const del = await latest();
    expect(del).toMatchObject({ action: "delete" });
    expect((await prisma.instructor.findUniqueOrThrow({ where: { id: "rev-instructor" } })).courses).toBe(0);
    expect((await revert(del.id)).status).toBe(200);
    expect((await prisma.course.findUniqueOrThrow({ where: { slug } })).deletedAt).toBeNull();
    expect((await prisma.instructor.findUniqueOrThrow({ where: { id: "rev-instructor" } })).courses).toBe(1);

    const undoCreate = await revert(createEntry.id); // back to "no such course"
    expect(undoCreate.status).toBe(200);
    expect(await prisma.course.findUnique({ where: { slug } })).toBeNull();
    expect(await prisma.section.count({ where: { id: "sec-rev-1" } })).toBe(0);
    expect((await revert(undoCreate.body.id)).status).toBe(200); // redo: the whole course is back
    expect(await prisma.lesson.count({ where: { id: "les-rev-1" } })).toBe(1);
    expect((await prisma.course.findUniqueOrThrow({ where: { slug } })).priceCents).toBe(1000);
  });

  it("courses: a revert keeps the live counters (a new enrolment does not cause a conflict)", async () => {
    await admin.patch("/api/admin/courses/react-from-scratch/featured").set(H).send({ featured: true });
    const feat = await latest();
    const s = await learner();
    await admin.post(`/api/admin/users/${s.user.id}/enrollments`).set(H).send({ slug: "react-from-scratch" });
    const before = await students("react-from-scratch");
    expect((await revert(feat.id)).status).toBe(200); // `students` changed since, but it is not part of the snapshot
    expect(await students("react-from-scratch")).toBe(before);
  });

  it("learner data: enrol and revert (counters follow), conflict after the learner moved on, force overwrites", async () => {
    const s = await learner({ name: "Lou Learner" });
    const before = await students(JS);
    await admin.post(`/api/admin/users/${s.user.id}/enrollments`).set(H).send({ slug: JS });
    const enrol = await latest();
    expect(enrol).toMatchObject({ table: "users", key: s.user.id });
    expect(enrol.before.enrollments).toEqual([]);
    expect(enrol.after.enrollments).toHaveLength(1);

    const rev = await revert(enrol.id);
    expect(rev.status).toBe(200);
    expect((await learning(s.user.id)).data.enrollments).toEqual([]);
    expect(await students(JS)).toBe(before);
    const redo = await revert(rev.body.id);
    expect(redo.status).toBe(200);
    expect(await students(JS)).toBe(before + 1);
    expect((await learning(s.user.id)).data.enrollments).toHaveLength(1);

    // the learner keeps learning: the old entry no longer describes the current record
    await s.agent.post(`/api/me/lessons/${await firstLesson(JS)}/complete`).set(H).send({ courseSlug: JS });
    const stale = await revert(redo.body.id);
    expect([stale.status, stale.body.error.code]).toEqual([409, "conflict"]);
    expect((await revert(redo.body.id, { force: true })).status).toBe(200);
    const d = (await learning(s.user.id)).data;
    expect(d.enrollments).toEqual([]);
    expect(d.progress).toEqual({});
    expect(await students(JS)).toBe(before);
  });

  it("learner data: reverting a refund brings back the paid order and the access", async () => {
    const b = await learner({ name: "Rex Refund" });
    const order = (await buy(b.agent, [PY])).body.order;
    const base = await students(PY);
    await admin.post(`/api/admin/orders/${order.id}/refund`).set(H).send({ userId: b.user.id });
    const refund = await latest();
    expect(refund.action).toBe("refund");
    expect(await students(PY)).toBe(base - 1);

    expect((await revert(refund.id)).status).toBe(200);
    const d = (await learning(b.user.id)).data;
    expect(d.orders).toHaveLength(1);
    expect(d.orders[0]).toMatchObject({ id: order.id, status: "paid", total: 29.99 });
    expect(d.enrollments.map((e: { slug: string }) => e.slug)).toEqual([PY]);
    expect(await students(PY)).toBe(base);
    expect(d.notifications.length).toBeGreaterThan(0); // the rest of the record came back too
  });
});

describe("acting as someone", () => {
  it("starts and ends acting: the session, hint cookies and /auth/me; /admin stays open", async () => {
    const s = await learner({ name: "Target Student" });
    const a = await agentFor(app, adminUser.email);
    const res = await a.post("/api/admin/act-as").set(H).send({ userId: s.user.id });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id: s.user.id, name: "Target Student", email: s.user.email, role: "student" });
    expect(cookie(res, "kw_session")).toContain("kw_session=student");
    expect(cookie(res, "kw_actor")).toContain("kw_actor=admin");

    const me = (await a.get("/api/auth/me")).body;
    expect([me.user.id, me.realUser.id]).toEqual([s.user.id, adminUser.id]);
    expect((await a.get("/api/me/learning")).status).toBe(200); // the student's data
    expect((await a.get("/api/instructor/dashboard")).status).toBe(403); // a student's permissions
    expect((await a.get("/api/admin/overview")).status).toBe(200); // but the real admin can still use /admin

    const exit = await a.post("/api/admin/act-as/exit").set(H);
    expect(exit.body).toMatchObject({ id: adminUser.id, role: "admin" });
    expect(cookie(exit, "kw_session")).toContain("kw_session=admin");
    expect(cookie(exit, "kw_actor")).toMatch(/kw_actor=;/); // cleared
    const after = (await a.get("/api/auth/me")).body;
    expect([after.user.id, after.realUser]).toEqual([adminUser.id, null]);
  });

  it("rules: the target must exist and be active; admins may act as admins; students cannot", async () => {
    const a = await agentFor(app, adminUser.email);
    const act = (userId: string) => a.post("/api/admin/act-as").set(H).send({ userId });
    expect((await act("ghost")).status).toBe(404);
    const banned = await createUser({ bannedAt: new Date() });
    const gone = await createUser({ deletedAt: new Date() });
    for (const u of [banned, gone]) expect([(await act(u.id)).status, u.id]).toEqual([422, u.id]);
    const other = await createUser({ role: "admin", name: "Other Admin" });
    expect((await act(other.id)).body).toMatchObject({ id: other.id, role: "admin" });
    expect((await act(adminUser.id)).body.id).toBe(adminUser.id); // acting as yourself = not acting
    expect((await a.get("/api/auth/me")).body.realUser).toBeNull();

    const s = await learner();
    expect((await s.agent.post("/api/admin/act-as").set(H).send({ userId: adminUser.id })).status).toBe(403);
    expect((await s.agent.post("/api/admin/act-as/exit").set(H)).status).toBe(403);
  });

  it("falls back to the real admin when the account being acted as is banned or deleted", async () => {
    const s = await learner();
    const a = await agentFor(app, adminUser.email);
    await a.post("/api/admin/act-as").set(H).send({ userId: s.user.id });
    await prisma.user.update({ where: { id: s.user.id }, data: { bannedAt: new Date() } });
    const me = (await a.get("/api/auth/me")).body;
    expect([me.user.id, me.realUser]).toEqual([adminUser.id, null]);
    expect((await a.get("/api/admin/overview")).status).toBe(200);
  });

  it("what a learner action does is audited with the real admin as actor, the whole record before/after, and can be reverted", async () => {
    const s = await learner({ name: "Sara Student" });
    const a = await agentFor(app, adminUser.email);
    await a.post("/api/admin/act-as").set(H).send({ userId: s.user.id });
    const log = async () => (await a.get("/api/admin/audit")).body as Entry[];
    const count = async () => (await log()).length;
    const lesson = await firstLesson(FREE);

    let n0 = await count();
    const step = async (request: Promise<{ status: number }>, summary: string) => {
      expect([(await request).status, summary]).toEqual([expect.any(Number), summary]);
      const l = await log();
      expect(l.length, summary).toBe(n0 + 1);
      n0++;
      expect(l[0]).toMatchObject({ action: "update", entity: "learner data", table: "users", key: s.user.id, summary: `${summary} (as Sara Student)`, actorId: adminUser.id, actingAs: { id: s.user.id, name: "Sara Student" } });
      return l[0]!;
    };

    const enrolled = await step(a.post("/api/me/enrollments").set(H).send({ slugs: [FREE] }), "Enrolled in courses");
    expect(enrolled.before.enrollments).toEqual([]);
    expect(enrolled.after.enrollments.map((e: { slug: string }) => e.slug)).toEqual([FREE]);
    await step(a.post(`/api/me/lessons/${lesson}/complete`).set(H).send({ courseSlug: FREE }), "Completed a lesson");
    await step(a.post("/api/me/notes").set(H).send({ courseSlug: FREE, lessonId: lesson, atSec: 3, text: "a note" }), "Added a note");
    await step(a.put(`/api/me/wishlist/${PY}`).set(H), "Changed wishlist");
    await step(a.delete(`/api/me/wishlist/${PY}`).set(H), "Changed wishlist");
    await step(a.put(`/api/me/reviews/${FREE}`).set(H).send({ rating: 5, comment: "great" }), "Submitted a review");
    await step(a.patch("/api/me/profile").set(H).send({ name: "Sara Student", bio: "hello", weeklyGoal: 4 }), "Updated profile");
    const bought = await step(buy(a, [PY]), "Placed an order");
    expect(bought.after.orders).toHaveLength(1);

    // the same order key again: replayed, nothing changed, nothing audited
    const key = randomUUID();
    n0 = await count();
    const o = await buy(a, [JS], key);
    expect(o.status).toBe(201);
    expect(await count()).toBe(n0 + 1);
    expect((await buy(a, [JS], key)).headers["idempotent-replay"]).toBe("true");
    expect(await count()).toBe(n0 + 1);

    // not audited: progress saves, deleting a note, reading notifications, settings, failed requests
    n0 = await count();
    const noteId = (await a.get("/api/me/learning")).body.notes[0].id;
    expect((await a.put("/api/me/progress").set(H).send({ courseSlug: FREE, lessonId: lesson, positionSec: 10, watchedSec: 5, day: "2026-01-02" })).status).toBe(204);
    expect((await a.delete(`/api/me/notes/${noteId}`).set(H)).status).toBe(204);
    expect((await a.post("/api/me/notifications/read").set(H).send({})).status).toBe(204);
    expect((await a.patch("/api/me/settings").set(H).send({ weeklyGoal: 3 })).status).toBe(200);
    expect((await a.post("/api/me/enrollments").set(H).send({ slugs: ["no-such-course"] })).status).toBe(404);
    expect(await count()).toBe(n0);

    // and an audited learner action can be reverted
    const t = await learner({ name: "Tom Target" });
    const b = await agentFor(app, adminUser.email);
    await b.post("/api/admin/act-as").set(H).send({ userId: t.user.id });
    await b.post("/api/me/enrollments").set(H).send({ slugs: [FREE] });
    const entry = (await b.get("/api/admin/audit")).body[0] as Entry;
    expect((await b.post(`/api/admin/audit/${entry.id}/revert`).set(H).send({})).status).toBe(200);
    expect((await b.get("/api/me/learning")).body.enrollments).toEqual([]);
  });

  it("a learner's own actions, and an instructor's, are not audited; an admin editing a course while acting as its instructor is, with actingAs", async () => {
    const s = await learner();
    const n0 = await prisma.auditLog.count();
    await s.agent.post("/api/me/enrollments").set(H).send({ slugs: [FREE] });
    expect(await prisma.auditLog.count()).toBe(n0);

    const instr = await createUser({ role: "instructor", name: "Ida Instructor" });
    await prisma.instructor.create({ data: { id: "ida-instructor", name: { en: "Ida", ar: "ا" }, headline: { en: "H", ar: "ع" }, bio: { en: "B", ar: "ن" } } });
    await prisma.user.update({ where: { id: instr.id }, data: { instructorId: "ida-instructor" } });
    const ia = await agentFor(app, instr.email);
    const draft = {
      instructorId: "ida-instructor", title: { en: "Acting Course", ar: "" }, subtitle: { en: "Sub", ar: "" }, description: { en: "A description that is long enough.", ar: "" },
      category: "development", level: "beginner", language: "en", price: 5, tags: ["web"], outcomes: [{ en: "Learn", ar: "" }], requirements: [],
      sections: [{ id: "sec-act-1", title: { en: "Intro", ar: "" }, lessons: [{ id: "les-act-1", title: { en: "One", ar: "" }, durationSec: 60, video: { type: "youtube", id: "dQw4w9WgXcQ" }, preview: false }] }],
      quiz: [], status: "draft",
    };
    const slug = (await ia.post("/api/instructor/courses").set(H).send(draft)).body.slug as string;
    expect(await prisma.auditLog.count()).toBe(n0);

    const a = await agentFor(app, adminUser.email);
    await a.post("/api/admin/act-as").set(H).send({ userId: instr.id });
    expect((await a.patch(`/api/instructor/courses/${slug}/status`).set(H).send({ status: "published" })).status).toBe(200);
    const e = (await a.get("/api/admin/audit")).body[0] as Entry;
    expect(e).toMatchObject({ action: "update", table: "courses", key: slug, summary: "Set “Acting Course” to published", actorId: adminUser.id, actingAs: { id: instr.id, name: "Ida Instructor" } });
  });
});
