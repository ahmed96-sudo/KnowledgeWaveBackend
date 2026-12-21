// Needs the test database (docker compose up). An admin's action while acting as a learner and its audit entry are ONE
// transaction: if the audit entry cannot be written, the learner's action must not happen either.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { prisma } from "../src/lib/prisma.js";
import { seedAll } from "../src/seed.js";
import { resetDb } from "./helpers/db.js";
import { H, agentFor, createUser } from "./helpers/users.js";

vi.mock("../src/lib/mail.js", () => ({ sendMail: vi.fn(async () => {}) }));
vi.mock("../src/admin/audit.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/admin/audit.js")>();
  return { ...actual, recordChange: vi.fn(actual.recordChange) };
});
const { recordChange } = await import("../src/admin/audit.js");

const app = createApp();
const FREE = "graphic-design-essentials";
const PY = "python-for-beginners";
const CARD = { name: "Amira Student", email: "amira@example.com", number: "4242 4242 4242 4242", expiry: "12/40", cvc: "123" };

beforeAll(async () => {
  await resetDb();
  await seedAll();
}, 60_000);
afterAll(() => prisma.$disconnect());

async function acting() {
  const admin = await createUser({ role: "admin" });
  const student = await createUser({ name: "Atomic Student" });
  const a = await agentFor(app, admin.email);
  await a.post("/api/admin/act-as").set(H).send({ userId: student.id });
  return { a, student };
}
const students = async (slug: string) => (await prisma.course.findUniqueOrThrow({ where: { slug } })).students;

describe("acting as someone: action + audit entry are atomic", () => {
  it("enrol: when the audit entry cannot be written nothing happens (no enrolment, counter, notification or entry)", async () => {
    const { a, student } = await acting();
    const before = await students(FREE);
    const entries = await prisma.auditLog.count();

    vi.mocked(recordChange).mockRejectedValueOnce(new Error("audit write failed"));
    const res = await a.post("/api/me/enrollments").set(H).send({ slugs: [FREE] });
    expect(res.status).toBe(500);

    expect(await prisma.enrollment.count({ where: { userId: student.id } })).toBe(0);
    expect(await prisma.notification.count({ where: { userId: student.id } })).toBe(0);
    expect(await students(FREE)).toBe(before);
    expect(await prisma.auditLog.count()).toBe(entries);

    // and the same request works once the log can be written: both exist, together
    expect((await a.post("/api/me/enrollments").set(H).send({ slugs: [FREE] })).status).toBe(200);
    expect(await prisma.enrollment.count({ where: { userId: student.id } })).toBe(1);
    expect(await prisma.auditLog.count()).toBe(entries + 1);
  });

  it("order (idempotent): a failed audit write rolls back the order AND the stored key, so a retry with the same key works", async () => {
    const { a, student } = await acting();
    const key = randomUUID();
    const buy = () => a.post("/api/me/orders").set(H).set("Idempotency-Key", key).send({ slugs: [PY], card: CARD });

    vi.mocked(recordChange).mockRejectedValueOnce(new Error("audit write failed"));
    expect((await buy()).status).toBe(500);
    expect(await prisma.order.count({ where: { userId: student.id } })).toBe(0);
    expect(await prisma.enrollment.count({ where: { userId: student.id } })).toBe(0);

    const retry = await buy(); // same key: the failed attempt left nothing behind
    expect([retry.status, retry.headers["idempotent-replay"]]).toEqual([201, undefined]);
    expect(await prisma.order.count({ where: { userId: student.id } })).toBe(1);
  });

  it("wishlist and profile too", async () => {
    const { a, student } = await acting();
    vi.mocked(recordChange).mockRejectedValueOnce(new Error("audit write failed"));
    expect((await a.put(`/api/me/wishlist/${PY}`).set(H)).status).toBe(500);
    expect(await prisma.wishlist.count({ where: { userId: student.id } })).toBe(0);

    vi.mocked(recordChange).mockRejectedValueOnce(new Error("audit write failed"));
    expect((await a.patch("/api/me/profile").set(H).send({ name: "Renamed Student", bio: "x", weeklyGoal: 3 })).status).toBe(500);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: student.id } })).name).toBe("Atomic Student");
  });
});
