// Needs the test database (docker compose up).
import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { prisma } from "../src/lib/prisma.js";
import { UserDataSchema } from "../src/schemas/learning.js";
import { seedAll } from "../src/seed.js";
import { resetDb } from "./helpers/db.js";
import { H, agentFor, createUser } from "./helpers/users.js";

const app = createApp();
const JS = "javascript-complete-guide"; // $49.99
const PY = "python-for-beginners"; // $29.99
const FREE = "graphic-design-essentials";
const CARD = { name: "Amira Student", email: "amira@example.com", number: "4242 4242 4242 4242", expiry: "12/40", cvc: "123" };

beforeAll(async () => {
  await resetDb();
  await seedAll();
}, 60_000);
afterAll(() => prisma.$disconnect());

async function learner() {
  const user = await createUser();
  return { user, agent: await agentFor(app, user.email) };
}
type Agent = Awaited<ReturnType<typeof learner>>["agent"];
const pay = (agent: Agent, body: Record<string, unknown>, key: string | null = randomUUID()) => {
  const r = agent.post("/api/me/orders").set(H);
  return (key ? r.set("Idempotency-Key", key) : r).send(body);
};
const data = async (agent: Agent) => (await agent.get("/api/me/learning")).body;

describe("POST /coupons/validate", () => {
  const validate = (code: string) => request(app).post("/api/coupons/validate").set(H).send({ code });

  it("returns the percent for an active code, whatever its spelling", async () => {
    for (const code of ["WAVE10", "wave10", "  Wave10 "]) expect((await validate(code)).body).toEqual({ code: "WAVE10", percent: 10 });
    expect((await validate("STUDENT20")).body).toEqual({ code: "STUDENT20", percent: 20 });
  });

  it("unknown, inactive and deleted codes are all 404", async () => {
    await prisma.coupon.createMany({ data: [{ code: "OFF50", percent: 50, active: false }, { code: "GONE30", percent: 30, active: true, deletedAt: new Date() }] });
    for (const code of ["NOPE", "OFF50", "GONE30"]) expect([(await validate(code)).status, code]).toEqual([404, code]);
    expect((await validate("")).status).toBe(422);
  });
});

describe("POST /me/orders", () => {
  it("needs a session and the Idempotency-Key header", async () => {
    expect((await request(app).post("/api/me/orders").set(H).set("Idempotency-Key", randomUUID()).send({ slugs: [JS], card: CARD })).status).toBe(401);
    const { agent } = await learner();
    const res = await pay(agent, { slugs: [JS], card: CARD }, null);
    expect([res.status, res.body.error.code]).toEqual([422, "validation"]);
    expect(res.body.error.details[0].path).toBe("Idempotency-Key");
    expect((await pay(agent, { slugs: [JS], card: CARD }, "short")).status).toBe(422); // keys are 8-128 characters
  });

  it("buys courses: order snapshot, enrolments, notifications, counters, coupon discount", async () => {
    const { user, agent } = await learner();
    await prisma.wishlist.create({ data: { userId: user.id, courseSlug: JS } });
    const before = await prisma.course.findUniqueOrThrow({ where: { slug: JS } });

    const res = await pay(agent, { slugs: [JS, PY], card: CARD, coupon: "wave10" });
    expect(res.status).toBe(201);
    expect(res.body.order).toMatchObject({ subtotal: 79.98, discount: 8, total: 71.98, coupon: "WAVE10", cardBrand: "visa", cardLast4: "4242", status: "paid" });
    expect(res.body.order.id).toMatch(/^KW-[0-9A-Z]+$/);
    expect(res.body.order.items).toMatchObject([{ slug: JS, price: 49.99, title: { en: "Complete JavaScript Guide" } }, { slug: PY, price: 29.99 }]);
    expect(JSON.stringify(res.body)).not.toContain("4242 4242"); // never the full card number
    expect(res.body.effects).toMatchObject({ xpGained: 0 });

    const d = await data(agent);
    expect(UserDataSchema.safeParse(d).success).toBe(true);
    expect(d.orders).toHaveLength(1);
    expect(d.orders[0].id).toBe(res.body.order.id);
    expect(d.enrollments.map((e: { slug: string }) => e.slug).sort()).toEqual([JS, PY].sort());
    expect(d.wishlist).toEqual([]);
    expect(d.notifications.map((n: { kind: string }) => n.kind).sort()).toEqual(["course", "course", "order"]);
    expect((await prisma.course.findUniqueOrThrow({ where: { slug: JS } })).students).toBe(before.students + 1);
  });

  it("prices come from the server: extra fields from the client are ignored", async () => {
    const { agent } = await learner();
    const res = await pay(agent, { slugs: [PY], card: CARD, price: 0.01, total: 0.01, items: [{ slug: PY, price: 0.01 }] });
    expect(res.body.order).toMatchObject({ subtotal: 29.99, discount: 0, total: 29.99 });
  });

  it("a snapshot: later price changes do not alter an old receipt", async () => {
    const { agent } = await learner();
    await pay(agent, { slugs: [PY], card: CARD });
    await prisma.course.update({ where: { slug: PY }, data: { priceCents: 9999 } });
    expect((await data(agent)).orders[0].items[0].price).toBe(29.99);
    await prisma.course.update({ where: { slug: PY }, data: { priceCents: 2999 } });
  });

  it("the decline test number is cardDeclined (402) and nothing is created", async () => {
    const { agent } = await learner();
    const res = await pay(agent, { slugs: [JS], card: { ...CARD, number: "4000 0000 0000 0002" } });
    expect([res.status, res.body.error.code]).toEqual([402, "cardDeclined"]);
    const d = await data(agent);
    expect([d.orders, d.enrollments]).toEqual([[], []]);
  });

  it("an invalid card is cardInvalid (422), a malformed body is validation", async () => {
    const { agent } = await learner();
    for (const card of [{ ...CARD, number: "4242 4242 4242 4243" }, { ...CARD, expiry: "01/20" }, { ...CARD, cvc: "12" }, { ...CARD, name: "A" }, { ...CARD, email: "nope" }]) {
      const res = await pay(agent, { slugs: [JS], card });
      expect([res.status, res.body.error.code], JSON.stringify(card)).toEqual([422, "cardInvalid"]);
    }
    for (const body of [{ card: CARD }, { slugs: [], card: CARD }, { slugs: [JS] }, { slugs: [JS], card: { number: "4242" } }]) {
      expect([(await pay(agent, body)).body.error.code, JSON.stringify(body)]).toEqual(["validation", JSON.stringify(body)]);
    }
  });

  it("refuses unknown or hidden courses, courses you own, all-free carts and bad coupons", async () => {
    const { user, agent } = await learner();
    expect((await pay(agent, { slugs: ["nope"], card: CARD })).status).toBe(404);

    await prisma.course.update({ where: { slug: PY }, data: { status: "draft" } });
    expect((await pay(agent, { slugs: [PY], card: CARD })).status).toBe(404);
    await prisma.course.update({ where: { slug: PY }, data: { status: "published" } });

    const free = await pay(agent, { slugs: [FREE], card: CARD });
    expect([free.status, free.body.error.code]).toEqual([422, "invalid"]);

    for (const coupon of ["NOPE", "OFF50"]) {
      await prisma.coupon.upsert({ where: { code: "OFF50" }, create: { code: "OFF50", percent: 50, active: false }, update: {} });
      const res = await pay(agent, { slugs: [JS], card: CARD, coupon });
      expect([res.status, res.body.error.code], coupon).toEqual([422, "invalid"]);
    }

    await prisma.enrollment.create({ data: { userId: user.id, courseSlug: JS } });
    const owned = await pay(agent, { slugs: [JS, PY], card: CARD });
    expect([owned.status, owned.body.error.code]).toEqual([422, "invalid"]);
    expect((await data(agent)).orders).toEqual([]);
  });

  it("a free course in a mixed cart is allowed and enrolled too", async () => {
    const { agent } = await learner();
    const res = await pay(agent, { slugs: [FREE, PY], card: CARD });
    expect(res.body.order).toMatchObject({ subtotal: 29.99, total: 29.99 });
    expect((await data(agent)).enrollments).toHaveLength(2);
  });

  it("the third enrolment unlocks the collector badge through checkout", async () => {
    const { agent } = await learner();
    const res = await pay(agent, { slugs: [FREE, PY, JS], card: CARD });
    expect(res.body.effects.newBadges).toEqual(["collector"]);
  });
});
