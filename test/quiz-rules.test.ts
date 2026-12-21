// DB-free: grading, answer normalisation, the weekly window and name abbreviation.
import { describe, expect, it } from "vitest";
import { abbreviate, weekStartUtc } from "../src/learning/leaderboard.js";
import { gradeQuiz, normalizeAnswers } from "../src/quiz/rules.js";

const qs = [{ answer: 2 }, { answer: 0 }, { answer: 3 }, { answer: 1 }];

describe("gradeQuiz (the frontend's rules)", () => {
  it("perfect, passing (70%), failing", () => {
    expect(gradeQuiz(qs, [2, 0, 3, 1])).toEqual({ score: 4, total: 4, passed: true, perfect: true });
    expect(gradeQuiz(qs, [2, 0, 3, 0])).toEqual({ score: 3, total: 4, passed: true, perfect: false }); // 75% >= 70%
    expect(gradeQuiz(qs, [2, 0, 0, 0])).toEqual({ score: 2, total: 4, passed: false, perfect: false });
  });

  it("unanswered (-1) and missing answers count wrong", () => {
    expect(gradeQuiz(qs, [-1, -1, -1, -1]).score).toBe(0);
    expect(gradeQuiz(qs, [2]).score).toBe(1);
  });

  it("the pass mark is 70%", () => {
    const ten = Array.from({ length: 10 }, () => ({ answer: 0 }));
    expect(gradeQuiz(ten, [0, 0, 0, 0, 0, 0, 0, 1, 1, 1]).passed).toBe(true); // 7/10
    expect(gradeQuiz(ten, [0, 0, 0, 0, 0, 0, 1, 1, 1, 1]).passed).toBe(false); // 6/10
  });

  it("normalizeAnswers gives exactly one entry per question", () => {
    expect(normalizeAnswers([1, 2], 4)).toEqual([1, 2, -1, -1]);
    expect(normalizeAnswers([1, 2, 3, 0, 1], 3)).toEqual([1, 2, 3]);
  });
});

describe("leaderboard helpers", () => {
  it("the week starts on Monday 00:00 UTC", () => {
    const monday = "2026-06-15T00:00:00.000Z";
    for (const d of ["2026-06-15T00:00:00Z", "2026-06-15T23:59:59Z", "2026-06-17T12:00:00Z", "2026-06-21T23:59:59Z"]) {
      expect(weekStartUtc(new Date(d)).toISOString(), d).toBe(monday);
    }
    expect(weekStartUtc(new Date("2026-06-22T00:00:00Z")).toISOString()).toBe("2026-06-22T00:00:00.000Z");
  });

  it("other learners are shown as 'First L.'", () => {
    expect(abbreviate("Layla Mansour")).toBe("Layla M.");
    expect(abbreviate("  Amira  Ben  Saeed ")).toBe("Amira S.");
    expect(abbreviate("Madonna")).toBe("Madonna");
    expect(abbreviate("ليلى منصور")).toBe("ليلى م.");
    expect(abbreviate("")).toBe("");
  });
});
