// Needs the test database (docker compose up).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { prisma } from "../src/lib/prisma.js";
import { seedAll } from "../src/seed.js";
import { resetDb } from "./helpers/db.js";
import { H, agentFor, createUser } from "./helpers/users.js";

const app = createApp();
const SLUG = "react-from-scratch";
let lessonId: string;
let instructorId: string;

beforeAll(async () => {
  await resetDb();
  await seedAll();
  lessonId = `${SLUG}-s1-l1`;
  instructorId = (await prisma.course.findUniqueOrThrow({ where: { slug: SLUG } })).instructorId;
}, 60_000);
afterAll(() => prisma.$disconnect());

type Who = "guest" | "stranger" | "enrolled" | "owner" | "admin";
async function as(who: Who) {
  if (who === "guest") return (await import("supertest")).default.agent(app);
  const user = await createUser({ role: who === "admin" ? "admin" : who === "owner" ? "instructor" : "student", name: `Test ${who}` });
  if (who === "enrolled") await prisma.enrollment.create({ data: { userId: user.id, courseSlug: SLUG } });
  if (who === "owner") await prisma.user.update({ where: { id: user.id }, data: { instructorId } });
  return agentFor(app, user.email);
}
const list = (a: Awaited<ReturnType<typeof as>>) => a.get(`/api/courses/${SLUG}/lessons/${lessonId}/qa`);
const ask = (a: Awaited<ReturnType<typeof as>>, text = "How does this work?") => a.post(`/api/courses/${SLUG}/lessons/${lessonId}/qa`).set(H).send({ text });

describe("Q&A access", () => {
  it("guests 401, strangers 403, enrolled learners / the course's instructor / admins allowed", async () => {
    expect((await list(await as("guest"))).status).toBe(401);
    expect((await list(await as("stranger"))).status).toBe(403);
    expect((await ask(await as("stranger"))).status).toBe(403);
    for (const who of ["enrolled", "owner", "admin"] as const) {
      expect((await list(await as(who))).status, who).toBe(200);
    }
  });

  it("an instructor of ANOTHER course is a stranger here", async () => {
    const other = await createUser({ role: "instructor" });
    await prisma.user.update({ where: { id: other.id }, data: { instructorId: instructorId === "omar-haddad" ? "layla-mansour" : "omar-haddad" } });
    expect((await list(await agentFor(app, other.email))).status).toBe(403);
  });

  it("the lesson must belong to the course", async () => {
    const a = await as("enrolled");
    expect((await a.get(`/api/courses/${SLUG}/lessons/nope/qa`)).status).toBe(404);
    expect((await a.get(`/api/courses/nope/lessons/${lessonId}/qa`)).status).toBe(404);
  });
});

describe("Q&A threads and replies", () => {
  it("lists the seeded thread; a new question comes first with the caller's name and no replies", async () => {
    const a = await as("enrolled");
    const before = (await list(a)).body;
    expect(before.length).toBeGreaterThanOrEqual(1);
    expect(before[0]).toMatchObject({ courseSlug: SLUG, lessonId, resolved: false });
    expect(before[0].replies[0]).toMatchObject({ role: "instructor" });

    const res = await ask(a, "  Why useEffect?  ");
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ author: "Test enrolled", text: "Why useEffect?", courseSlug: SLUG, lessonId, replies: [], resolved: false });
    const after = (await list(a)).body;
    expect(after).toHaveLength(before.length + 1);
    expect(after[0].id).toBe(res.body.id);
  });

  it("replies carry the caller's role and come back oldest first", async () => {
    const learner = await as("enrolled");
    const thread = (await ask(learner)).body;
    const r1 = await learner.post(`/api/qa/${thread.id}/replies`).set(H).send({ text: "Me too" });
    const r2 = await (await as("owner")).post(`/api/qa/${thread.id}/replies`).set(H).send({ text: "Here is the answer" });
    const r3 = await (await as("admin")).post(`/api/qa/${thread.id}/replies`).set(H).send({ text: "Admin note" });
    expect(r1.status).toBe(201);
    expect([r1.body.role, r2.body.role, r3.body.role]).toEqual(["student", "instructor", "admin"]);
    expect(r2.body).toMatchObject({ author: "Test owner", text: "Here is the answer" });

    const replies = (await list(learner)).body.find((t: { id: string }) => t.id === thread.id).replies;
    expect(replies.map((r: { text: string }) => r.text)).toEqual(["Me too", "Here is the answer", "Admin note"]);
  });

  it("replying needs access to the course and an existing thread", async () => {
    const thread = (await ask(await as("enrolled"))).body;
    const stranger = await as("stranger");
    expect((await stranger.post(`/api/qa/${thread.id}/replies`).set(H).send({ text: "hi" })).status).toBe(403);
    expect((await (await as("enrolled")).post("/api/qa/nope/replies").set(H).send({ text: "hi" })).status).toBe(404);
  });

  it("validates the text", async () => {
    const a = await as("enrolled");
    for (const text of ["", "   ", "x".repeat(2001)]) expect((await ask(a, text)).status, text.slice(0, 5)).toBe(422);
  });
});
