// Needs the test database (docker compose up). BACKEND_SPEC §2.6.
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { ApiError } from "../src/lib/errors.js";
import { idempotent, requestHash } from "../src/idempotency/index.js";
import { prisma } from "../src/lib/prisma.js";
import { errorHandler } from "../src/middleware/error.js";
import { seedAll } from "../src/seed.js";
import { resetDb } from "./helpers/db.js";
import { H, agentFor, createUser } from "./helpers/users.js";

const app = createApp();
const JS = "javascript-complete-guide";
const PY = "python-for-beginners";
const FREE = "graphic-design-essentials";
const CARD = { name: "Amira Student", email: "amira@example.com", number: "4242 4242 4242 4242", expiry: "12/40", cvc: "123" };

beforeAll(async () => {
  await resetDb();
  await seedAll();
}, 60_000);
afterAll(() => prisma.$disconnect());

async function learner(enrolled: string[] = []) {
  const user = await createUser();
  for (const slug of enrolled) await prisma.enrollment.create({ data: { userId: user.id, courseSlug: slug } });
  return { user, agent: await agentFor(app, user.email) };
}
type Agent = Awaited<ReturnType<typeof learner>>["agent"];
const checkout = (agent: Agent, key: string, slugs = [JS]) => agent.post("/api/me/orders").set(H).set("Idempotency-Key", key).send({ slugs, card: CARD });
const orders = (userId: string) => prisma.order.count({ where: { userId } });

describe("checkout with the same key", () => {
  it("same key + same body twice: one order, the stored response is replayed with Idempotent-Replay", async () => {
    const { user, agent } = await learner();
    const key = randomUUID();
    const first = await checkout(agent, key);
    const second = await checkout(agent, key);
    expect([first.status, second.status]).toEqual([201, 201]);
    expect(second.body).toEqual(first.body);
    expect(first.headers["idempotent-replay"]).toBeUndefined();
    expect(second.headers["idempotent-replay"]).toBe("true");
    expect(await orders(user.id)).toBe(1);
    expect(await prisma.enrollment.count({ where: { userId: user.id } })).toBe(1);
    expect(await prisma.notification.count({ where: { userId: user.id, kind: "order" } })).toBe(1);
  });

  it("the same key with a different body is rejected (422 idempotencyKeyReuse) and nothing is created", async () => {
    const { user, agent } = await learner();
    const key = randomUUID();
    await checkout(agent, key, [JS]);
    const res = await checkout(agent, key, [PY]);
    expect([res.status, res.body.error.code]).toEqual([422, "idempotencyKeyReuse"]);
    expect(await orders(user.id)).toBe(1);
  });

  it("key order inside the body does not matter", async () => {
    const { user, agent } = await learner();
    const key = randomUUID();
    await agent.post("/api/me/orders").set(H).set("Idempotency-Key", key).send({ slugs: [JS], card: CARD });
    const res = await agent.post("/api/me/orders").set(H).set("Idempotency-Key", key).send({ card: { cvc: "123", expiry: "12/40", number: "4242 4242 4242 4242", email: "amira@example.com", name: "Amira Student" }, slugs: [JS] });
    expect(res.headers["idempotent-replay"]).toBe("true");
    expect(await orders(user.id)).toBe(1);
  });

  it("two simultaneous requests with one key create one order", async () => {
    const { user, agent } = await learner();
    const key = randomUUID();
    const results = await Promise.all([checkout(agent, key), checkout(agent, key)]);
    const statuses = results.map((r) => r.status).sort();
    expect(statuses.every((s) => s === 201 || s === 409)).toBe(true);
    expect(statuses).toContain(201);
    for (const r of results.filter((r) => r.status === 409)) expect(r.body.error.code).toBe("requestInProgress");
    expect(await orders(user.id)).toBe(1);
    expect((await checkout(agent, key)).headers["idempotent-replay"]).toBe("true"); // afterwards it replays
  });

  it("an expired key can be used again", async () => {
    const { user, agent } = await learner();
    const key = randomUUID();
    await checkout(agent, key, [JS]);
    await prisma.idempotencyKey.updateMany({ where: { userId: user.id, key }, data: { expiresAt: new Date(Date.now() - 1000) } });
    const res = await checkout(agent, key, [PY]); // a different body is fine now: the old key is gone
    expect([res.status, res.headers["idempotent-replay"]]).toEqual([201, undefined]);
    expect(await orders(user.id)).toBe(2);
  });

  it("one user's key never replays another user's response", async () => {
    const a = await learner();
    const b = await learner();
    const key = randomUUID();
    const first = await checkout(a.agent, key);
    const second = await checkout(b.agent, key);
    expect(second.headers["idempotent-replay"]).toBeUndefined();
    expect(second.body.order.id).not.toBe(first.body.order.id);
    expect([await orders(a.user.id), await orders(b.user.id)]).toEqual([1, 1]);
  });

  it("a business failure is stored too: a declined card replays as declined", async () => {
    const { user, agent } = await learner();
    const key = randomUUID();
    const send = () => agent.post("/api/me/orders").set(H).set("Idempotency-Key", key).send({ slugs: [JS], card: { ...CARD, number: "4000 0000 0000 0002" } });
    const first = await send();
    const second = await send();
    expect([first.status, second.status, second.body.error.code]).toEqual([402, 402, "cardDeclined"]);
    expect(second.headers["idempotent-replay"]).toBe("true");
    expect(await orders(user.id)).toBe(0);
  });

  it("an abandoned in-progress key (a crash) does not block forever, a fresh one answers 409", async () => {
    const { user, agent } = await learner();
    const hash = requestHash("POST", "/api/me/orders", { slugs: [JS], card: CARD });
    const row = { userId: user.id, method: "POST", path: "/api/me/orders", requestHash: hash, status: "in_progress", expiresAt: new Date(Date.now() + 3_600_000) };

    const fresh = randomUUID();
    await prisma.idempotencyKey.create({ data: { ...row, key: fresh } });
    const busy = await checkout(agent, fresh);
    expect([busy.status, busy.body.error.code]).toEqual([409, "requestInProgress"]);

    const stale = randomUUID();
    await prisma.idempotencyKey.create({ data: { ...row, key: stale, createdAt: new Date(Date.now() - 5 * 60_000) } });
    expect((await checkout(agent, stale)).status).toBe(201);
  });
});

describe("the other endpoints honour an optional key", () => {
  it("progress saves: a retried save counts its watch time once", async () => {
    const { user, agent } = await learner([FREE]);
    const lesson = (await prisma.lesson.findFirstOrThrow({ where: { section: { course: { slug: FREE } } }, orderBy: [{ section: { position: "asc" } }, { position: "asc" }] })).id;
    const body = { courseSlug: FREE, lessonId: lesson, positionSec: 30, watchedSec: 100, day: "2026-03-01" };
    const key = randomUUID();
    for (let i = 0; i < 3; i++) expect((await agent.put("/api/me/progress").set(H).set("Idempotency-Key", key).send(body)).status).toBe(204);
    expect((await prisma.activityDay.findUniqueOrThrow({ where: { userId_day: { userId: user.id, day: "2026-03-01" } } })).seconds).toBe(100);
    // without a key two saves DO add up: the key is what makes the retry safe
    await agent.put("/api/me/progress").set(H).send(body);
    expect((await prisma.activityDay.findUniqueOrThrow({ where: { userId_day: { userId: user.id, day: "2026-03-01" } } })).seconds).toBe(200);
  });

  it("notes: a retried request creates one note and returns the same one", async () => {
    const { user, agent } = await learner([FREE]);
    const lesson = (await prisma.lesson.findFirstOrThrow({ where: { section: { course: { slug: FREE } } } })).id;
    const key = randomUUID();
    const send = () => agent.post("/api/me/notes").set(H).set("Idempotency-Key", key).send({ courseSlug: FREE, lessonId: lesson, atSec: 5, text: "once" });
    const [a, b] = [await send(), await send()];
    expect([a.status, b.status]).toEqual([201, 201]);
    expect(b.body.id).toBe(a.body.id);
    expect(await prisma.note.count({ where: { userId: user.id } })).toBe(1);
  });

  it("quiz attempts: a retry creates one attempt and awards the XP once", async () => {
    const { user, agent } = await learner([FREE]);
    const lessons = await prisma.lesson.findMany({ where: { section: { course: { slug: FREE } } }, select: { id: true } });
    await prisma.lessonProgress.createMany({ data: lessons.map((l) => ({ userId: user.id, lessonId: l.id, completed: true, completedAt: new Date() })) });
    const key = randomUUID();
    const send = () => agent.post(`/api/courses/${FREE}/quiz-attempts`).set(H).set("Idempotency-Key", key).send({ answers: [0, 0, 0, 0], durationSec: 30 });
    const [a, b] = [await send(), await send()];
    expect(b.body).toEqual(a.body);
    expect(await prisma.quizAttempt.count({ where: { userId: user.id } })).toBe(1);
    expect(await prisma.xpEvent.count({ where: { userId: user.id, type: "quiz" } })).toBe(1);
  });

  it("Q&A: a retried question or reply is created once", async () => {
    const { agent } = await learner([FREE]);
    const lesson = `${FREE}-s1-l1`;
    const askKey = randomUUID();
    const ask = () => agent.post(`/api/courses/${FREE}/lessons/${lesson}/qa`).set(H).set("Idempotency-Key", askKey).send({ text: "Question?" });
    const [q1, q2] = [await ask(), await ask()];
    expect(q2.body.id).toBe(q1.body.id);
    expect(await prisma.qaThread.count({ where: { courseSlug: FREE, text: "Question?" } })).toBe(1);

    const replyKey = randomUUID();
    const reply = () => agent.post(`/api/qa/${q1.body.id}/replies`).set(H).set("Idempotency-Key", replyKey).send({ text: "Answer" });
    await reply();
    await reply();
    expect(await prisma.qaReply.count({ where: { threadId: q1.body.id } })).toBe(1);
  });

  it("without a key the endpoints behave as before; an invalid key is rejected", async () => {
    const { agent } = await learner([FREE]);
    const lesson = `${FREE}-s1-l1`;
    const post = () => agent.post(`/api/courses/${FREE}/lessons/${lesson}/qa`).set(H).send({ text: "no key" });
    expect([(await post()).status, (await post()).status]).toEqual([201, 201]);
    expect((await agent.post(`/api/courses/${FREE}/lessons/${lesson}/qa`).set(H).set("Idempotency-Key", "bad key!").send({ text: "x" })).status).toBe(422);
  });
});

describe("the middleware itself", () => {
  /** A tiny app with a fake signed-in user, to exercise failures a real endpoint cannot produce on demand. */
  async function miniApp(work: () => Promise<{ status: number; body?: unknown }>) {
    const user = await createUser();
    const a = express();
    a.use(express.json());
    a.use((req, _res, next) => {
      req.auth = { sid: "s", realUser: user, effectiveUser: user, acting: false };
      next();
    });
    a.post("/x", idempotent({}, work));
    a.use(errorHandler);
    return { a, user };
  }
  const send = (a: express.Express, key: string) => request(a).post("/x").set("Idempotency-Key", key).send({ n: 1 });

  it("an unexpected error (5xx) is NOT stored: the retry runs again, then replays", async () => {
    let calls = 0;
    const { a, user } = await miniApp(async () => {
      calls++;
      if (calls === 1) throw new Error("database blew up");
      return { status: 200, body: { ok: true } };
    });
    const key = randomUUID();
    expect((await send(a, key)).status).toBe(500);
    expect(await prisma.idempotencyKey.count({ where: { userId: user.id } })).toBe(0);
    expect((await send(a, key)).status).toBe(200);
    expect((await send(a, key)).headers["idempotent-replay"]).toBe("true");
    expect(calls).toBe(2);
  });

  it("a business failure (4xx) is stored and replayed without running the work again", async () => {
    let calls = 0;
    const { a } = await miniApp(async () => {
      calls++;
      throw new ApiError("forbidden", "nope");
    });
    const key = randomUUID();
    const first = await send(a, key);
    const second = await send(a, key);
    expect([first.status, second.status, second.body.error.code, second.headers["idempotent-replay"], calls]).toEqual([403, 403, "forbidden", "true", 1]);
  });

  it("the stored result commits together with the work: if the work fails, nothing of it remains", async () => {
    const { a, user } = await miniApp(async () => {
      throw new Error("after partial work");
    });
    await send(a, randomUUID());
    expect(await prisma.idempotencyKey.count({ where: { userId: user.id } })).toBe(0);
  });
});
