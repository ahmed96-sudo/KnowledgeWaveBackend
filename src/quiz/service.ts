import { loadCourse, commit, lessonsOf, requireEnrolled, xpEvent } from "../learning/service.js";
import { XP } from "../learning/gamification.js";
import { ApiError } from "../lib/errors.js";
import type { Localized } from "../lib/localized.js";
import { prisma, type Tx } from "../lib/prisma.js";
import type { Ctx } from "../learning/settle.js";
import { gradeQuiz, normalizeAnswers, type QuizQuestion } from "./rules.js";

/** The course's own quiz if the instructor wrote one, otherwise its category's question bank (possibly empty). */
async function questionsFor(course: { quiz: unknown; categorySlug: string }, db: Tx = prisma): Promise<QuizQuestion[]> {
  const own = course.quiz as QuizQuestion[] | null;
  if (own && own.length > 0) return own;
  const bank = await db.quizBankQuestion.findMany({ where: { categorySlug: course.categorySlug }, orderBy: { position: "asc" } });
  return bank.map((b) => ({ id: b.id, q: b.q as Localized, options: b.options as Localized[], answer: b.answer }));
}

/** Enrolled AND every lesson completed, else forbidden. */
async function requireEligible(ctx: Pick<Ctx, "tx" | "userId">, slug: string, lessonIds: string[]) {
  await requireEnrolled(ctx as Ctx, slug);
  const done = await ctx.tx.lessonProgress.count({ where: { userId: ctx.userId, completed: true, lessonId: { in: lessonIds } } });
  if (done < lessonIds.length) throw new ApiError("forbidden", "Finish every lesson to take the quiz");
}

/** The questions WITHOUT their answers. An empty list means this course has no quiz. */
export async function getQuiz(userId: string, slug: string) {
  const course = await loadCourse(slug);
  await requireEligible({ tx: prisma, userId }, slug, lessonsOf(course).map((l) => l.id));
  const questions = await questionsFor(course);
  return { questions: questions.map(({ id, q, options }) => ({ id, q, options })) };
}

/** Grades on the server. XP: first pass 50 (+25 if perfect), any other attempt 5. */
export async function submitAttempt(userId: string, slug: string, input: { answers: number[]; durationSec: number }, now = new Date(), tx?: Tx) {
  const course = await loadCourse(slug, tx);
  const questions = await questionsFor(course, tx);
  if (questions.length === 0) throw new ApiError("invalid", "This course has no quiz");
  const answers = normalizeAnswers(input.answers, questions.length);
  const result = gradeQuiz(questions, answers);

  const { result: attempt, effects } = await commit(userId, now, async (ctx) => {
    await requireEligible(ctx, slug, lessonsOf(course).map((l) => l.id));
    const alreadyPassed = (await ctx.tx.quizAttempt.count({ where: { userId, courseSlug: slug, passed: true } })) > 0;
    const row = await ctx.tx.quizAttempt.create({
      data: { userId, courseSlug: slug, score: result.score, total: result.total, passed: result.passed, at: ctx.tick(), durationSec: input.durationSec, answers },
    });
    const reward = result.passed && !alreadyPassed ? XP.quizPass + (result.perfect ? XP.quizPerfectBonus : 0) : XP.quizRetry;
    await xpEvent(ctx, "quiz", reward, row.id);
    return row;
  }, undefined, tx);

  return {
    effects,
    attempt: { id: attempt.id, courseSlug: attempt.courseSlug, score: attempt.score, total: attempt.total, passed: attempt.passed, at: attempt.at.toISOString(), durationSec: attempt.durationSec, answers: attempt.answers },
    // the right answers are revealed only after grading, so the result screen can show the review
    result: { ...result, correct: questions.map((q) => q.answer) },
  };
}

/** The correct option of every question, for tests and the demo seed. */
export async function correctAnswers(slug: string) {
  return (await questionsFor(await loadCourse(slug))).map((q) => q.answer);
}
