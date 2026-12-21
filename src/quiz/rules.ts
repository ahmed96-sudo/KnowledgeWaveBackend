import { PASS_MARK } from "../learning/gamification.js";

export type QuizQuestion = { id: string; q: { en: string; ar: string }; options: { en: string; ar: string }[]; answer: number };

/** The frontend's gradeQuiz: an unanswered question (-1, or a missing entry) counts wrong. */
export function gradeQuiz(questions: Pick<QuizQuestion, "answer">[], answers: number[]) {
  const score = questions.reduce((n, q, i) => n + (answers[i] === q.answer ? 1 : 0), 0);
  const total = questions.length;
  return { score, total, passed: score / total >= PASS_MARK, perfect: score === total };
}

/** Exactly one entry per question: missing answers become -1, extras are dropped. */
export const normalizeAnswers = (answers: number[], count: number) => Array.from({ length: count }, (_, i) => answers[i] ?? -1);
