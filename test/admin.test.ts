// Needs the test database (docker compose up). Mail is mocked: nothing is sent to Mailpit.
import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { sendMail } from "../src/lib/mail.js";
import { prisma } from "../src/lib/prisma.js";
import { seedAll } from "../src/seed.js";
import { resetDb } from "./helpers/db.js";
import { H, PASSWORD, agentFor, createUser } from "./helpers/users.js";

vi.mock("../src/lib/mail.js", () => ({ sendMail: vi.fn(async () => {}) }));
const mail = vi.mocked(sendMail);

const app = createApp();
const JS = "javascript-complete-guide"; // $49.99
const PY = "python-for-beginners"; // $29.99
const CARD = { name: "Amira Student", email: "amira@example.com", number: "4242 4242 4242 4242", expiry: "12/40", cvc: "123" };

let admin: Awaited<ReturnType<typeof agentFor>>;
let adminUser: Awaited<ReturnType<typeof createUser>>;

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
const learning = async (id: string) => (await admin.get(`/api/admin/users/${id}/learning`)).body;
const latestAudit = async () => (await admin.get("/api/admin/audit")).body[0];
const buy = (agent: Awaited<ReturnType<typeof agentFor>>, slugs: string[]) =>
  agent.post("/api/me/orders").set(H).set("Idempotency-Key", randomUUID()).send({ slugs, card: CARD });

describe("access", () => {
  it("needs a session, and the REAL user must be an admin", async () => {
    expect((await request(app).get("/api/admin/overview")).status).toBe(401);
    const s = await learner();
    expect((await s.agent.get("/api/admin/overview")).status).toBe(403);
    const i = await learner({ role: "instructor" });
    expect((await i.agent.get("/api/admin/users")).status).toBe(403);
    expect((await admin.get("/api/admin/overview")).status).toBe(200);
  });
});

describe("overview", () => {
  it("counts accounts, courses, enrollments and orders, with a 30-day platform series", async () => {
    const b = await learner();
    expect((await buy(b.agent, [JS])).status).toBe(201);
    const res = await admin.get("/api/admin/overview");
    expect(res.status).toBe(200);
    const o = res.body;
    expect(o.users).toBe(await prisma.user.count({ where: { deletedAt: null } }));
    expect(o.students).toBe(await prisma.user.count({ where: { deletedAt: null, role: "student" } }));
    expect(o.courses).toBe(await prisma.course.count({ where: { deletedAt: null } }));
    expect(o.published).toBe(await prisma.course.count({ where: { deletedAt: null, status: "published" } }));
    expect(o.enrollments).toBe(await prisma.enrollment.count());
    expect(o.orders).toBe(await prisma.order.count());
    expect(o.series).toHaveLength(30);
    const today = o.series[29];
    expect(today.enrollments).toBeGreaterThanOrEqual(1);
    expect(today.revenue).toBeGreaterThanOrEqual(50); // gross: the whole $49.99, no platform fee taken off
    expect(o.revenue30).toBe(o.series.reduce((n: number, p: { revenue: number }) => n + p.revenue, 0));
    expect(Array.isArray(o.recent)).toBe(true);
  });
});

describe("users", () => {
  it("lists every account (banned and deleted too) without any password data, oldest first", async () => {
    const banned = await createUser({ bannedAt: new Date(), name: "Banned One" });
    const deleted = await createUser({ deletedAt: new Date(), name: "Deleted One" });
    const res = await admin.get("/api/admin/users");
    expect(res.status).toBe(200);
    const ids = res.body.map((u: { id: string }) => u.id);
    expect(ids).toContain(banned.id);
    expect(ids).toContain(deleted.id);
    expect(JSON.stringify(res.body)).not.toMatch(/password/i);
    const row = res.body.find((u: { id: string }) => u.id === banned.id);
    expect(row).toMatchObject({ name: "Banned One", role: "student", enrollments: 0, certificates: 0, bannedAt: expect.any(String) });
    const times = res.body.map((u: { createdAt: string }) => u.createdAt);
    expect(times).toEqual([...times].sort());
  });

  it("edits name, email and role; refuses a taken email and demoting yourself", async () => {
    const s = await learner({ name: "Old Name" });
    const other = await createUser({ email: "taken@example.com" });
    const patch = (id: string, body: object) => admin.patch(`/api/admin/users/${id}`).set(H).send(body);

    expect((await patch(s.user.id, { name: "New Name", email: "Taken@Example.com", role: "student" })).body.error.code).toBe("emailTaken");
    expect((await patch(s.user.id, { name: "New Name", email: "fresh@example.com", role: "student" })).status).toBe(204);
    expect(await prisma.user.findUnique({ where: { id: s.user.id } })).toMatchObject({ name: "New Name", email: "fresh@example.com" });
    expect(await latestAudit()).toMatchObject({ action: "update", entity: "account", summary: "Updated Old Name: details", table: "accounts", key: s.user.id });
    expect((await patch("nope", { name: "X", email: "x@example.com", role: "student" })).status).toBe(404);
    expect((await patch(adminUser.id, { name: "Root Admin", email: adminUser.email, role: "student" })).body.error.code).toBe("forbidden");
    expect(other.id).toBeTruthy();
  });

  it("promoting to instructor creates the public profile, audited as its own create", async () => {
    const s = await learner({ name: "Lina Teacher" });
    expect((await admin.patch(`/api/admin/users/${s.user.id}`).set(H).send({ name: "Lina Teacher", email: s.user.email, role: "instructor" })).status).toBe(204);
    const u = await prisma.user.findUniqueOrThrow({ where: { id: s.user.id } });
    expect(u.role).toBe("instructor");
    expect(u.instructorId).toBe("lina-teacher");
    expect(await prisma.instructor.findUnique({ where: { id: "lina-teacher" } })).toMatchObject({ rating: 0, students: 0, courses: 0 });
    const [account, profile] = (await admin.get("/api/admin/audit")).body;
    expect(account).toMatchObject({ table: "accounts", summary: "Updated Lina Teacher: role → instructor" });
    expect(profile).toMatchObject({ action: "create", entity: "instructor profile", table: "instructors", key: "lina-teacher", before: null });
  });

  it("ban / unban: the person is signed out at once; you cannot ban yourself", async () => {
    const s = await learner({ name: "Sam Student" });
    expect((await s.agent.get("/api/auth/me")).status).toBe(200);
    expect((await admin.post(`/api/admin/users/${s.user.id}/ban`).set(H)).status).toBe(204);
    expect((await s.agent.get("/api/auth/me")).status).toBe(401); // sessions were destroyed
    expect((await request(app).post("/api/auth/login").set(H).send({ email: s.user.email, password: PASSWORD })).body.error.code).toBe("banned");
    expect(await latestAudit()).toMatchObject({ action: "ban", summary: "Banned Sam Student", before: expect.not.objectContaining({ bannedAt: expect.anything() }), after: { bannedAt: expect.any(String) } });
    expect((await admin.post(`/api/admin/users/${s.user.id}/unban`).set(H)).status).toBe(204);
    expect((await agentFor(app, s.user.email)).get).toBeTruthy(); // can sign in again
    expect(await latestAudit()).toMatchObject({ action: "unban", summary: "Unbanned Sam Student" });
    expect((await admin.post(`/api/admin/users/${adminUser.id}/ban`).set(H)).body.error.code).toBe("forbidden");
    expect((await admin.post(`/api/admin/users/nope/ban`).set(H)).status).toBe(404);
  });

  it("delete / restore are soft; you cannot delete yourself", async () => {
    const s = await learner({ name: "Dana Delete" });
    expect((await admin.delete(`/api/admin/users/${s.user.id}`).set(H)).status).toBe(204);
    expect((await s.agent.get("/api/auth/me")).status).toBe(401);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: s.user.id } })).deletedAt).not.toBeNull();
    expect(await latestAudit()).toMatchObject({ action: "delete", summary: "Deleted Dana Delete" });
    expect((await admin.post(`/api/admin/users/${s.user.id}/restore`).set(H)).status).toBe(204);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: s.user.id } })).deletedAt).toBeNull();
    expect((await admin.delete(`/api/admin/users/${adminUser.id}`).set(H)).body.error.code).toBe("forbidden");
  });

  it("reset-password emails a random one-time password, signs the person out, and never audits the secret", async () => {
    const s = await learner({ name: "Rita Reset" });
    mail.mockClear();
    expect((await admin.post(`/api/admin/users/${s.user.id}/reset-password`).set(H)).status).toBe(204);
    expect(mail).toHaveBeenCalledTimes(1);
    const msg = mail.mock.calls[0]![0];
    expect(msg.to).toBe(s.user.email);
    const temp = /Your temporary password: (\S+)/.exec(msg.text)![1]!;
    expect(temp.length).toBeGreaterThanOrEqual(12);
    expect((await s.agent.get("/api/auth/me")).status).toBe(401);
    expect((await request(app).post("/api/auth/login").set(H).send({ email: s.user.email, password: PASSWORD })).status).toBe(401);
    expect((await request(app).post("/api/auth/login").set(H).send({ email: s.user.email, password: temp })).status).toBe(200);
    const entry = await latestAudit();
    expect(entry).toMatchObject({ action: "update", summary: "Reset password for Rita Reset" });
    expect(JSON.stringify(entry)).not.toContain(temp);
    expect(JSON.stringify(entry)).not.toMatch(/passwordHash|argon2/);
  });
});

describe("a learner's record", () => {
  it("enrol (paid courses too), unenrol keeps progress, reset-progress clears that course", async () => {
    const s = await learner({ name: "Lena Learner" });
    const students = async () => (await prisma.course.findUniqueOrThrow({ where: { slug: JS } })).students;
    const before = await students();

    expect((await admin.post(`/api/admin/users/${s.user.id}/enrollments`).set(H).send({ slug: JS })).status).toBe(204); // $49.99, no payment
    expect(await students()).toBe(before + 1);
    let l = await learning(s.user.id);
    expect(l.data.enrollments.map((e: { slug: string }) => e.slug)).toEqual([JS]);
    expect(l.enrollments[0]).toMatchObject({ slug: JS, progress: 0, course: { slug: JS } });
    expect(await latestAudit()).toMatchObject({ action: "update", entity: "learner data", table: "users", key: s.user.id, summary: `Enrolled in ${JS} (Lena Learner)` });

    const firstLesson = (await prisma.lesson.findFirstOrThrow({ where: { section: { course: { slug: JS } } }, orderBy: [{ section: { position: "asc" } }, { position: "asc" }] })).id;
    expect((await s.agent.post(`/api/me/lessons/${firstLesson}/complete`).set(H).send({ courseSlug: JS })).status).toBe(200);
    await s.agent.post("/api/me/notes").set(H).send({ courseSlug: JS, lessonId: firstLesson, atSec: 5, text: "remember" });
    expect((await learning(s.user.id)).enrollments[0].progress).toBeGreaterThan(0);

    expect((await admin.delete(`/api/admin/users/${s.user.id}/enrollments/${JS}`).set(H)).status).toBe(204);
    expect(await students()).toBe(before);
    l = await learning(s.user.id);
    expect(l.data.enrollments).toEqual([]);
    expect(l.data.progress[firstLesson]).toMatchObject({ completed: true }); // progress is kept
    expect((await admin.delete(`/api/admin/users/${s.user.id}/enrollments/${JS}`).set(H)).status).toBe(204); // already gone: fine
    expect(await students()).toBe(before); // and not counted twice

    await admin.post(`/api/admin/users/${s.user.id}/enrollments`).set(H).send({ slug: JS });
    expect((await admin.post(`/api/admin/users/${s.user.id}/enrollments/${JS}/reset-progress`).set(H)).status).toBe(204);
    l = await learning(s.user.id);
    expect(l.data.progress).toEqual({});
    expect(l.data.lastLesson).toEqual({});
    expect(l.data.notes).toEqual([]);
    expect(l.data.certificates).toEqual([]);
    expect(l.data.enrollments).toHaveLength(1); // still enrolled
    expect((await admin.get("/api/admin/users/nope/learning")).status).toBe(404);
    expect((await admin.post(`/api/admin/users/${s.user.id}/enrollments`).set(H).send({ slug: "no-such-course" })).status).toBe(404);
  });
});

describe("orders and refunds", () => {
  it("lists every order, newest first, with the buyer", async () => {
    const b = await learner({ name: "Olga Order" });
    const res = await buy(b.agent, [PY]);
    const list = (await admin.get("/api/admin/orders")).body;
    expect(list[0]).toMatchObject({ id: res.body.order.id, userId: b.user.id, userName: "Olga Order", status: "paid", total: 29.99 });
    const dates = list.map((o: { createdAt: string }) => o.createdAt);
    expect(dates).toEqual([...dates].sort().reverse());
  });

  it("refund marks the order refunded and removes the access it granted (and the student counts)", async () => {
    const b = await learner({ name: "Rex Refund" });
    const order = (await buy(b.agent, [JS, PY])).body.order;
    const students = async (slug: string) => (await prisma.course.findUniqueOrThrow({ where: { slug } })).students;
    const [js, py] = [await students(JS), await students(PY)];

    const key = randomUUID();
    const refund = () => admin.post(`/api/admin/orders/${order.id}/refund`).set(H).set("Idempotency-Key", key).send({ userId: b.user.id });
    const first = await refund();
    expect(first.status).toBe(204);
    const d = (await learning(b.user.id)).data;
    expect(d.orders[0].status).toBe("refunded");
    expect(d.enrollments).toEqual([]);
    expect([await students(JS), await students(PY)]).toEqual([js - 1, py - 1]);
    expect(await latestAudit()).toMatchObject({ action: "refund", entity: "learner data", summary: `Refunded order ${order.id} (Rex Refund)` });

    const again = await refund(); // a double click with the same key: the stored answer, nothing runs twice
    expect([again.status, again.headers["idempotent-replay"]]).toEqual([204, "true"]);
    expect([await students(JS), await students(PY)]).toEqual([js - 1, py - 1]);
    // a NEW key is a new request: now it really is "already refunded"
    const res = await admin.post(`/api/admin/orders/${order.id}/refund`).set(H).send({ userId: b.user.id });
    expect([res.status, res.body.error.code]).toEqual([422, "invalid"]);
  });

  it("keeps the access another paid order still covers; wrong user or unknown order is invalid", async () => {
    const b = await learner();
    const order = (await buy(b.agent, [JS])).body.order;
    await prisma.order.create({
      data: { id: `KW-COVER${Date.now()}`, userId: b.user.id, subtotalCents: 4999, discountCents: 0, totalCents: 4999, cardBrand: "visa", cardLast4: "4242", status: "paid", items: { create: [{ courseSlug: JS, title: { en: "x", ar: "x" }, priceCents: 4999 }] } },
    });
    expect((await admin.post(`/api/admin/orders/${order.id}/refund`).set(H).send({ userId: b.user.id })).status).toBe(204);
    expect((await learning(b.user.id)).data.enrollments.map((e: { slug: string }) => e.slug)).toEqual([JS]);

    const other = await learner();
    const o2 = (await buy(other.agent, [PY])).body.order;
    for (const [orderId, userId] of [[o2.id, b.user.id], ["KW-NOPE", other.user.id], [o2.id, "ghost"]] as const) {
      const res = await admin.post(`/api/admin/orders/${orderId}/refund`).set(H).send({ userId });
      expect([res.status, res.body.error.code]).toEqual([422, "invalid"]);
    }
  });
});

describe("reviews", () => {
  it("lists all reviews incl. hidden; hide and restore do not touch the course rating", async () => {
    const s = await learner({ name: "Ria Reviewer" });
    await admin.post(`/api/admin/users/${s.user.id}/enrollments`).set(H).send({ slug: PY });
    expect((await s.agent.put(`/api/me/reviews/${PY}`).set(H).send({ rating: 2, comment: "meh" })).status).toBe(200);
    const course = await prisma.course.findUniqueOrThrow({ where: { slug: PY } });
    const mine = (await admin.get("/api/admin/reviews")).body.find((r: { author: { en: string } }) => r.author.en === "Ria Reviewer");
    expect(mine).toMatchObject({ slug: PY, hidden: false, rating: 2 });

    expect((await admin.post(`/api/admin/reviews/${mine.id}/hide`).set(H)).status).toBe(204);
    expect((await admin.get("/api/admin/reviews")).body.find((r: { id: string }) => r.id === mine.id).hidden).toBe(true);
    expect((await request(app).get(`/api/courses/${PY}/reviews`)).body.some((r: { id: string }) => r.id === mine.id)).toBe(false);
    expect(await latestAudit()).toMatchObject({ action: "delete", entity: "review", table: "hiddenReviews", key: mine.id, before: null, after: true });
    expect(await prisma.course.findUniqueOrThrow({ where: { slug: PY } })).toMatchObject({ rating: course.rating, ratingCount: course.ratingCount });

    expect((await admin.post(`/api/admin/reviews/${mine.id}/restore`).set(H)).status).toBe(204);
    expect((await admin.get("/api/admin/reviews")).body.find((r: { id: string }) => r.id === mine.id).hidden).toBe(false);
    expect(await latestAudit()).toMatchObject({ action: "restore", before: true, after: null });
    expect((await admin.post("/api/admin/reviews/nope/hide").set(H)).status).toBe(404);
  });
});

describe("courses", () => {
  it("lists drafts, archived and deleted courses; featured and restore are audited", async () => {
    const slug = "react-from-scratch";
    const before = await prisma.course.findUniqueOrThrow({ where: { slug } });
    expect((await admin.patch(`/api/admin/courses/${slug}/featured`).set(H).send({ featured: !before.featured })).status).toBe(204);
    expect((await prisma.course.findUniqueOrThrow({ where: { slug } })).featured).toBe(!before.featured);
    expect(await latestAudit()).toMatchObject({ action: "update", entity: "course", table: "courses", key: slug });
    expect((await admin.patch(`/api/admin/courses/${slug}/featured`).set(H).send({ featured: before.featured })).status).toBe(204);

    await prisma.course.update({ where: { slug }, data: { deletedAt: new Date() } });
    const listed = (await admin.get("/api/admin/courses")).body;
    expect(listed.find((c: { slug: string }) => c.slug === slug)).toMatchObject({ deletedAt: expect.any(String) });
    expect(listed.every((c: { quiz?: unknown }) => c.quiz === undefined)).toBe(true); // answers stay out of the list
    expect((await request(app).get(`/api/courses/${slug}`)).status).toBe(404);
    expect((await admin.post(`/api/admin/courses/${slug}/restore`).set(H)).status).toBe(204);
    expect((await request(app).get(`/api/courses/${slug}`)).status).toBe(200);
    expect(await latestAudit()).toMatchObject({ action: "restore", summary: expect.stringContaining("Restored course") });
    expect((await admin.post("/api/admin/courses/nope/restore").set(H)).status).toBe(404);
  });
});

describe("categories and coupons", () => {
  const cat = (slug: string, over: object = {}) => ({ slug, name: { en: "Robotics", ar: "الروبوتات" }, description: { en: "Robots", ar: "روبوتات" }, icon: "Bot", ...over });

  it("categories: create (invalid if the slug exists), update, soft delete, restore", async () => {
    expect((await admin.post("/api/admin/categories").set(H).send(cat("robotics"))).status).toBe(204);
    expect((await admin.post("/api/admin/categories").set(H).send(cat("robotics"))).body.error.code).toBe("invalid");
    expect((await admin.post("/api/admin/categories").set(H).send({ slug: "x", name: { en: "X" } })).status).toBe(422);
    expect((await admin.put("/api/admin/categories/robotics").set(H).send(cat("robotics", { icon: "Cpu" }))).status).toBe(204);
    expect((await admin.put("/api/admin/categories/ghost").set(H).send(cat("ghost"))).status).toBe(404);
    expect((await admin.delete("/api/admin/categories/robotics").set(H)).status).toBe(204);
    const listed = (await admin.get("/api/admin/categories")).body;
    expect(listed.find((c: { slug: string }) => c.slug === "robotics")).toMatchObject({ icon: "Cpu", deletedAt: expect.any(String) });
    expect((await request(app).get("/api/categories")).body.some((c: { slug: string }) => c.slug === "robotics")).toBe(false);
    expect((await admin.post("/api/admin/categories/robotics/restore").set(H)).status).toBe(204);
    expect((await request(app).get("/api/categories")).body.some((c: { slug: string }) => c.slug === "robotics")).toBe(true);
    expect(await latestAudit()).toMatchObject({ action: "restore", table: "categories", key: "robotics" });
  });

  it("coupons: the code is trimmed and upper-cased; update, soft delete, restore", async () => {
    expect((await admin.post("/api/admin/coupons").set(H).send({ code: "  spring15 ", percent: 15, active: true })).status).toBe(204);
    expect((await admin.post("/api/admin/coupons").set(H).send({ code: "SPRING15", percent: 5, active: true })).body.error.code).toBe("invalid");
    expect((await admin.post("/api/admin/coupons").set(H).send({ code: "AB", percent: 5, active: true })).status).toBe(422);
    expect((await admin.post("/api/admin/coupons").set(H).send({ code: "TOOBIG", percent: 101, active: true })).status).toBe(422);
    expect((await request(app).post("/api/coupons/validate").set(H).send({ code: "spring15" })).body).toEqual({ code: "SPRING15", percent: 15 });
    expect((await admin.put("/api/admin/coupons/spring15").set(H).send({ code: "SPRING15", percent: 25, active: false })).status).toBe(204);
    expect((await request(app).post("/api/coupons/validate").set(H).send({ code: "SPRING15" })).status).toBe(404); // inactive
    expect((await admin.delete("/api/admin/coupons/SPRING15").set(H)).status).toBe(204);
    expect((await admin.get("/api/admin/coupons")).body.find((c: { code: string }) => c.code === "SPRING15")).toMatchObject({ percent: 25, active: false, deletedAt: expect.any(String) });
    expect((await admin.post("/api/admin/coupons/SPRING15/restore").set(H)).status).toBe(204);
    expect((await admin.put("/api/admin/coupons/NOPE99").set(H).send({ code: "NOPE99", percent: 5, active: true })).status).toBe(404);
  });
});

describe("Q&A moderation", () => {
  it("deletes a thread with its replies", async () => {
    const s = await learner();
    await admin.post(`/api/admin/users/${s.user.id}/enrollments`).set(H).send({ slug: PY });
    const lesson = await prisma.lesson.findFirstOrThrow({ where: { section: { course: { slug: PY } } } });
    const t = (await s.agent.post(`/api/courses/${PY}/lessons/${lesson.id}/qa`).set(H).send({ text: "How do I start?" })).body;
    expect(t.id).toBeTruthy();
    expect((await admin.delete(`/api/admin/qa/${t.id}`).set(H)).status).toBe(204);
    expect(await prisma.qaThread.count({ where: { id: t.id } })).toBe(0);
    expect((await admin.delete(`/api/admin/qa/${t.id}`).set(H)).status).toBe(404);
  });
});

describe("audit list", () => {
  it("is newest first and every entry has the documented fields", async () => {
    const list = (await admin.get("/api/admin/audit")).body;
    expect(list.length).toBeGreaterThan(5);
    const times = list.map((e: { at: string }) => e.at);
    expect(times).toEqual([...times].sort().reverse());
    expect(list[0]).toMatchObject({ id: expect.any(String), actorId: adminUser.id, actorName: "Root Admin", action: expect.any(String), entity: expect.any(String), summary: expect.any(String), table: expect.any(String), key: expect.any(String) });
    expect(list[0].actingAs).toBeUndefined();
  });

  it("instructor edits are not audited; an admin editing a course through the instructor endpoints is", async () => {
    const instr = await createUser({ role: "instructor", name: "Ivan Instructor" });
    await prisma.instructor.create({ data: { id: "ivan-instructor", name: { en: "Ivan", ar: "ايفان" }, headline: { en: "H", ar: "ع" }, bio: { en: "B", ar: "ن" } } });
    await prisma.user.update({ where: { id: instr.id }, data: { instructorId: "ivan-instructor" } });
    const ia = await agentFor(app, instr.email);
    const count = () => prisma.auditLog.count();
    const draft = {
      instructorId: "ivan-instructor", title: { en: "Audit Me", ar: "" }, subtitle: { en: "Sub", ar: "" }, description: { en: "A description that is long enough.", ar: "" },
      category: "development", level: "beginner", language: "en", price: 10, tags: ["web"], outcomes: [{ en: "Learn", ar: "" }], requirements: [],
      sections: [{ id: "sec-audit-1", title: { en: "Intro", ar: "" }, lessons: [{ id: "les-audit-1", title: { en: "One", ar: "" }, durationSec: 60, video: { type: "youtube", id: "dQw4w9WgXcQ" }, preview: false }] }],
      quiz: [], status: "draft",
    };
    const n0 = await count();
    const created = await ia.post("/api/instructor/courses").set(H).send(draft);
    expect(created.status).toBe(201);
    expect(await count()).toBe(n0); // an instructor's own edit: not audited

    const edited = await admin.put(`/api/instructor/courses/${created.body.slug}`).set(H).send({ ...draft, price: 20 });
    expect(edited.status).toBe(200);
    expect(await count()).toBe(n0 + 1);
    const e = await latestAudit();
    expect(e).toMatchObject({ action: "update", entity: "course", table: "courses", key: created.body.slug, summary: "Updated course “Audit Me” (draft)" });
    expect([e.before.price, e.after.price]).toEqual([10, 20]);
    expect(e.after.students).toBeUndefined(); // counters are not part of a snapshot
  });
});
