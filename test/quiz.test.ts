// Needs the test database (docker compose up).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { Prisma } from "../src/generated/prisma/client.js";
import { prisma } from "../src/lib/prisma.js";
import { correctAnswers } from "../src/quiz/service.js";
import { seedAll } from "../src/seed.js";
import { resetDb } from "./helpers/db.js";
import { H, agentFor, createUser } from "./helpers/users.js";

const app = createApp();
const SLUG = "graphic-design-essentials"; // free, category "design" (4-question bank), 9 lessons

beforeAll(async () => {
  await resetDb();
  await seedAll();
}, 60_000);
afterAll(() => prisma.$disconnect());

/** A learner enrolled in SLUG who has (optionally) completed every lesson. */
async function learner(opts: { finished?: boolean; enrolled?: boolean } = {}) {
  const { finished = true, enrolled = true } = opts;
  const user = await createUser();
  if (enrolled) await prisma.enrollment.create({ data: { userId: user.id, courseSlug: SLUG } });
  if (enrolled && finished) {
    const lessons = await prisma.lesson.findMany({ where: { section: { course: { slug: SLUG } } }, select: { id: true } });
    await prisma.lessonProgress.createMany({ data: lessons.map((l) => ({ userId: user.id, lessonId: l.id, completed: true, completedAt: new Date() })) });
  }
  return { user, agent: await agentFor(app, user.email) };
}
type Agent = Awaited<ReturnType<typeof learner>>["agent"];
const attempt = (agent: Agent, answers: number[], durationSec = 60) => agent.post(`/api/courses/${SLUG}/quiz-attempts`).set(H).send({ answers, durationSec });
const data = async (agent: Agent) => (await agent.get("/api/me/learning")).body;

describe("GET /courses/:slug/quiz", () => {
  it("needs enrolment and every lesson completed", async () => {
    for (const opts of [{ enrolled: false }, { finished: false }]) {
      const { agent } = await learner(opts);
      const res = await agent.get(`/api/courses/${SLUG}/quiz`);
      expect([res.status, res.body.error.code], JSON.stringify(opts)).toEqual([403, "forbidden"]);
    }
    expect((await (await import("supertest")).default(app).get(`/api/courses/${SLUG}/quiz`)).status).toBe(401);
  });

  it("returns the category bank's questions WITHOUT their answers", async () => {
    const { agent } = await learner();
    const res = await agent.get(`/api/courses/${SLUG}/quiz`);
    expect(res.status).toBe(200);
    expect(res.body.questions).toHaveLength(4);
    for (const q of res.body.questions) {
      expect(Object.keys(q).sort()).toEqual(["id", "options", "q"]);
      expect(q.options).toHaveLength(4);
    }
    expect(JSON.stringify(res.body)).not.toContain("answer");
  });

  it("the instructor's own quiz takes precedence over the bank", async () => {
    const own = [{ id: "own-1", q: { en: "Own?", ar: "؟" }, options: [0, 1, 2, 3].map((n) => ({ en: `o${n}`, ar: `خ${n}` })), answer: 2 }];
    await prisma.course.update({ where: { slug: SLUG }, data: { quiz: own } });
    const { agent } = await learner();
    const res = await agent.get(`/api/courses/${SLUG}/quiz`);
    expect(res.body.questions.map((q: { id: string }) => q.id)).toEqual(["own-1"]);
    expect(JSON.stringify(res.body)).not.toContain('"answer"');
    expect((await attempt(agent, [2])).body.result).toMatchObject({ score: 1, total: 1, perfect: true, correct: [2] });
    await prisma.course.update({ where: { slug: SLUG }, data: { quiz: Prisma.DbNull } });
  });

  it("a course with no quiz and no bank returns an empty list, and an attempt is refused", async () => {
    await prisma.category.create({ data: { slug: "empty-cat", name: { en: "E", ar: "ف" }, description: { en: "E", ar: "ف" }, icon: "code" } });
    const original = (await prisma.course.findUniqueOrThrow({ where: { slug: SLUG } })).categorySlug;
    await prisma.course.update({ where: { slug: SLUG }, data: { categorySlug: "empty-cat" } });
    const { agent } = await learner();
    expect((await agent.get(`/api/courses/${SLUG}/quiz`)).body).toEqual({ questions: [] });
    const res = await attempt(agent, []);
    expect([res.status, res.body.error.code]).toEqual([422, "invalid"]);
    await prisma.course.update({ where: { slug: SLUG }, data: { categorySlug: original } });
  });
});

describe("POST /courses/:slug/quiz-attempts", () => {
  it("is refused until the course is finished", async () => {
    const { agent } = await learner({ finished: false });
    expect((await attempt(agent, [0, 0, 0, 0])).status).toBe(403);
  });

  it("a perfect first attempt: 75 XP, quiz-ace, and the correct answers are revealed after grading", async () => {
    const { agent } = await learner();
    const correct = await correctAnswers(SLUG);
    const res = await attempt(agent, correct, 142);
    expect(res.status).toBe(200);
    expect(res.body.effects.xpGained).toBe(75);
    expect(res.body.effects.newBadges).toContain("quiz-ace");
    expect(res.body.result).toEqual({ score: 4, total: 4, passed: true, perfect: true, correct });
    expect(res.body.attempt).toMatchObject({ courseSlug: SLUG, score: 4, total: 4, passed: true, durationSec: 142, answers: correct });

    const d = await data(agent);
    expect(d.quizAttempts).toHaveLength(1);
    expect(d.xpEvents.find((e: { type: string }) => e.type === "quiz")).toMatchObject({ amount: 75, refId: res.body.attempt.id });
  });

  it("failing gives 5 XP; the first PASS then gives 50 (not perfect); later attempts give 5 again", async () => {
    const { agent } = await learner();
    const correct = await correctAnswers(SLUG);
    const wrong = correct.map((c) => (c + 1) % 4);

    const fail = await attempt(agent, wrong);
    expect([fail.body.result.passed, fail.body.effects.xpGained]).toEqual([false, 5]);

    const pass = await attempt(agent, [correct[0]!, correct[1]!, correct[2]!, wrong[3]!]); // 3/4 = 75%: passes, not perfect
    expect([pass.body.result.passed, pass.body.result.perfect, pass.body.effects.xpGained]).toEqual([true, false, 50]);
    expect(pass.body.effects.newBadges).not.toContain("quiz-ace");

    const again = await attempt(agent, correct);
    expect([again.body.result.perfect, again.body.effects.xpGained]).toEqual([true, 5]); // a retake after passing
    expect(again.body.effects.newBadges).toContain("quiz-ace"); // but a perfect score still earns the badge

    const d = await data(agent);
    expect(d.quizAttempts.map((a: { id: string }) => a.id)).toEqual([again.body.attempt.id, pass.body.attempt.id, fail.body.attempt.id]); // newest first
  });

  it("unanswered questions count wrong and short answer lists are padded", async () => {
    const { agent } = await learner();
    const res = await attempt(agent, [-1, -1]);
    expect(res.body.result).toMatchObject({ score: 0, total: 4, passed: false });
    expect(res.body.attempt.answers).toEqual([-1, -1, -1, -1]);
  });

  it("validates the body", async () => {
    const { agent } = await learner();
    for (const body of [{ answers: [4], durationSec: 1 }, { answers: [-2], durationSec: 1 }, { answers: [1.5], durationSec: 1 }, { answers: "x", durationSec: 1 }, { answers: [], durationSec: -1 }, { answers: [] }]) {
      expect((await agent.post(`/api/courses/${SLUG}/quiz-attempts`).set(H).send(body)).status, JSON.stringify(body)).toBe(422);
    }
  });
});
