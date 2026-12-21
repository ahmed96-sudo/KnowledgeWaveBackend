// DB-free: the course builder rules (draft validation and draft -> course conversion) and the analytics maths.
import { describe, expect, it } from "vitest";
import { dailySeries, percent } from "../src/instructor/analytics.js";
import { DraftSchema, draftToCourse, mirror, validateDraft, type Draft } from "../src/instructor/draft.js";
import { CourseSchema } from "../src/schemas/course.js";

const yt = (id = "dQw4w9WgXcQ", extra: object = {}) => ({ type: "youtube" as const, id, ...extra });
const lesson = (id: string, over: object = {}) => ({ id, title: { en: `Lesson ${id}`, ar: "" }, durationSec: 100.4, video: yt(), preview: false, ...over });

function makeDraft(over: Partial<Draft> = {}): Draft {
  return {
    instructorId: "omar-haddad",
    title: { en: "My Course", ar: "" },
    subtitle: { en: "A subtitle", ar: "" },
    description: { en: "A description that is long enough.", ar: "" },
    category: "development",
    level: "beginner",
    language: "en",
    price: 10,
    tags: [" web ", "", "js"],
    outcomes: [{ en: "Learn things", ar: "" }, { en: "", ar: "" }],
    requirements: [],
    sections: [{ id: "sec-1", title: { en: "Intro", ar: "" }, lessons: [lesson("l1"), lesson("l2")] }],
    quiz: [],
    status: "draft",
    ...over,
  };
}
const keys = (d: Draft, level: "draft" | "publish") => validateDraft(d, level).map((i) => `${i.step}.${i.key}`).sort();

describe("validateDraft", () => {
  it("a complete draft has no issues at either level", () => {
    expect(keys(makeDraft(), "draft")).toEqual([]);
    expect(keys(makeDraft(), "publish")).toEqual([]);
  });

  it("draft level: the minimum to store it safely", () => {
    expect(keys(makeDraft({ title: { en: "", ar: "  " } }), "draft")).toEqual(["basics.title"]);
    expect(keys(makeDraft({ title: { en: "", ar: "عنوان" } }), "draft")).toEqual([]); // either language is enough
    expect(keys(makeDraft({ category: "" }), "draft")).toEqual(["basics.category"]);
    expect(keys(makeDraft({ sections: [] }), "draft")).toEqual(["curriculum.noLessons"]);
    expect(keys(makeDraft({ sections: [{ id: "s", title: { en: "", ar: "" }, lessons: [lesson("a", { title: { en: " ", ar: "" } })] }] }), "draft")).toEqual(["curriculum.lessonTitle"]);
    expect(keys(makeDraft({ sections: [{ id: "s", title: { en: "S", ar: "" }, lessons: [lesson("a", { video: yt("short") })] }] }), "draft")).toEqual(["curriculum.lessonVideo"]);
    expect(keys(makeDraft({ sections: [{ id: "s", title: { en: "S", ar: "" }, lessons: [lesson("a", { video: { type: "upload", assetId: "" } })] }] }), "draft")).toEqual(["curriculum.lessonVideo"]);
    expect(keys(makeDraft({ sections: [{ id: "s", title: { en: "S", ar: "" }, lessons: [lesson("a", { durationSec: 0 })] }] }), "draft")).toEqual(["curriculum.lessonDuration"]);
    expect(keys(makeDraft({ price: -1 }), "draft")).toEqual(["pricing.price"]);
    expect(keys(makeDraft({ price: 20, originalPrice: 10 }), "draft")).toEqual(["pricing.originalPrice"]);
  });

  it("a quiz question needs text, all 4 options and an answer 0..3", () => {
    const q = (over: object = {}) => ({ id: "q", q: { en: "Q?", ar: "" }, options: [0, 1, 2, 3].map((n) => ({ en: `o${n}`, ar: "" })), answer: 1, ...over });
    expect(keys(makeDraft({ quiz: [q()] }), "draft")).toEqual([]);
    for (const bad of [q({ q: { en: "", ar: "" } }), q({ options: [{ en: "a", ar: "" }] }), q({ options: [0, 1, 2, 3].map((n) => ({ en: n === 2 ? "" : "x", ar: "" })) }), q({ answer: 4 }), q({ answer: -1 })]) {
      expect(keys(makeDraft({ quiz: [bad] }), "draft")).toEqual(["quiz.questionIncomplete"]);
    }
  });

  it("publish level also needs a description, subtitle, an outcome and titled sections", () => {
    expect(keys(makeDraft({ description: { en: "too short", ar: "" } }), "publish")).toEqual(["basics.description"]);
    expect(keys(makeDraft({ description: { en: "", ar: "وصف طويل بما يكفي للنشر الآن" } }), "publish")).toEqual([]);
    expect(keys(makeDraft({ subtitle: { en: "", ar: "" } }), "publish")).toEqual(["basics.subtitle"]);
    expect(keys(makeDraft({ outcomes: [{ en: "", ar: "" }] }), "publish")).toEqual(["basics.outcomes"]);
    expect(keys(makeDraft({ sections: [{ id: "s", title: { en: "", ar: "" }, lessons: [lesson("a")] }] }), "publish")).toEqual(["curriculum.sectionTitle"]);
    // none of these block saving a draft
    expect(keys(makeDraft({ description: { en: "x", ar: "" }, subtitle: { en: "", ar: "" }, outcomes: [] }), "draft")).toEqual([]);
  });
});

describe("draftToCourse", () => {
  const convert = (d: Draft, opts: Partial<Parameters<typeof draftToCourse>[1]> = {}) =>
    draftToCourse(d, { slug: "my-course", creatorName: "Omar Haddad", now: new Date("2026-06-15T10:00:00Z"), ...opts });

  it("produces a valid Course: id, slug, credit, date, rounding, duration", () => {
    const c = convert(makeDraft());
    expect(CourseSchema.safeParse(c).success).toBe(true);
    expect([c.id, c.slug, c.credit.channel, c.updatedAt]).toEqual(["c-my-course", "my-course", "Omar Haddad", "2026-06-15"]);
    expect(c.sections[0]!.lessons.map((l) => l.durationSec)).toEqual([100, 100]);
    expect(c.durationSec).toBe(200);
    expect([c.rating, c.ratingCount, c.students, c.featured, c.bestseller]).toEqual([0, 0, 0, false, false]);
  });

  it("mirrors one language into the other, and falls back to the title for a missing subtitle/description", () => {
    expect(mirror({ en: " Hi ", ar: "" })).toEqual({ en: "Hi", ar: "Hi" });
    expect(mirror({ en: "", ar: "مرحبا" })).toEqual({ en: "مرحبا", ar: "مرحبا" });
    const c = convert(makeDraft({ title: { en: "", ar: "دورة" }, subtitle: { en: "", ar: "" }, description: { en: "", ar: "" } }));
    expect([c.title, c.subtitle, c.description]).toEqual([{ en: "دورة", ar: "دورة" }, { en: "دورة", ar: "دورة" }, { en: "دورة", ar: "دورة" }]);
    expect(c.sections[0]!.lessons[0]!.title).toEqual({ en: "Lesson l1", ar: "Lesson l1" });
  });

  it("drops empty sections and names untitled ones 'Section N' (counting the kept ones)", () => {
    const c = convert(makeDraft({ sections: [{ id: "a", title: { en: "", ar: "" }, lessons: [] }, { id: "b", title: { en: "", ar: "" }, lessons: [lesson("x")] }, { id: "c", title: { en: "Named", ar: "" }, lessons: [lesson("y")] }] }));
    expect(c.sections.map((s) => s.id)).toEqual(["b", "c"]);
    expect(c.sections[0]!.title).toEqual({ en: "Section 1", ar: "القسم 1" });
    expect(c.sections[1]!.title).toEqual({ en: "Named", ar: "Named" });
  });

  it("guarantees exactly one free preview only when there is none", () => {
    expect(convert(makeDraft()).sections[0]!.lessons.map((l) => l.preview)).toEqual([true, false]);
    const d = makeDraft({ sections: [{ id: "s", title: { en: "S", ar: "" }, lessons: [lesson("a"), lesson("b", { preview: true })] }] });
    expect(convert(d).sections[0]!.lessons.map((l) => l.preview)).toEqual([false, true]);
  });

  it("the public preview is the first lesson, a YouTube one capped at 3 minutes", () => {
    const first = (video: object) => convert(makeDraft({ sections: [{ id: "s", title: { en: "S", ar: "" }, lessons: [lesson("a", { video })] }] })).previewVideo;
    expect(first(yt("dQw4w9WgXcQ"))).toEqual(yt("dQw4w9WgXcQ", { end: 180 }));
    expect(first(yt("dQw4w9WgXcQ", { start: 60 }))).toEqual(yt("dQw4w9WgXcQ", { start: 60, end: 240 }));
    expect(first(yt("dQw4w9WgXcQ", { start: 10, end: 50 }))).toEqual(yt("dQw4w9WgXcQ", { start: 10, end: 50 }));
    expect(first(yt("dQw4w9WgXcQ", { start: 10, end: 5000 }))).toEqual(yt("dQw4w9WgXcQ", { start: 10, end: 190 }));
    expect(first({ type: "upload", assetId: "asset-1", mimeType: "video/mp4" })).toEqual({ type: "upload", assetId: "asset-1", mimeType: "video/mp4" });
  });

  it("thumbnail: the draft's own, else the first lesson's YouTube frame, else its poster, else a placeholder", () => {
    expect(convert(makeDraft({ thumbnail: "data:image/png;base64,AAA" })).thumbnail).toBe("data:image/png;base64,AAA");
    expect(convert(makeDraft()).thumbnail).toBe("https://img.youtube.com/vi/dQw4w9WgXcQ/hqdefault.jpg");
    const upload = (thumbnail?: string) => makeDraft({ sections: [{ id: "s", title: { en: "S", ar: "" }, lessons: [lesson("a", { video: { type: "upload", assetId: "a1" }, thumbnail })] }] });
    expect(convert(upload("data:image/jpeg;base64,POSTER")).thumbnail).toBe("data:image/jpeg;base64,POSTER");
    expect(convert(upload()).thumbnail).toMatch(/^data:image\/svg\+xml/);
  });

  it("price: originalPrice is kept only when higher; outcomes default; tags trimmed; requirements filtered", () => {
    expect(convert(makeDraft({ price: 10, originalPrice: 30 })).originalPrice).toBe(30);
    expect(convert(makeDraft({ price: 10, originalPrice: 10 })).originalPrice).toBeUndefined();
    expect(convert(makeDraft({ outcomes: [] })).outcomes).toEqual([{ en: "Learn the fundamentals", ar: "تعلّم الأساسيات" }]);
    const c = convert(makeDraft({ requirements: [{ en: "A laptop", ar: "" }, { en: "", ar: "" }] }));
    expect([c.tags, c.outcomes, c.requirements]).toEqual([["web", "js"], [{ en: "Learn things", ar: "Learn things" }], [{ en: "A laptop", ar: "A laptop" }]]);
  });

  it("quiz: omitted when empty, mirrored when present", () => {
    expect(convert(makeDraft()).quiz).toBeUndefined();
    const q = { id: "q", q: { en: "Q?", ar: "" }, options: [0, 1, 2, 3].map((n) => ({ en: "", ar: `خ${n}` })), answer: 2 };
    expect(convert(makeDraft({ quiz: [q] })).quiz).toEqual([{ id: "q", q: { en: "Q?", ar: "Q?" }, options: [0, 1, 2, 3].map((n) => ({ en: `خ${n}`, ar: `خ${n}` })), answer: 2 }]);
  });

  it("editing keeps the id and the statistics of the existing course", () => {
    const c = convert(makeDraft(), { existing: { id: "c-old-id", rating: 4.5, ratingCount: 12, students: 99, featured: true, bestseller: true } });
    expect([c.id, c.rating, c.ratingCount, c.students, c.featured, c.bestseller]).toEqual(["c-old-id", 4.5, 12, 99, true, true]);
  });
});

describe("DraftSchema limits", () => {
  it("accepts a normal draft and refuses absurd sizes", () => {
    expect(DraftSchema.safeParse(makeDraft()).success).toBe(true);
    const many = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `s${i}`, title: { en: "S", ar: "" }, lessons: [] }));
    expect(DraftSchema.safeParse(makeDraft({ sections: many(51) })).success).toBe(false);
    expect(DraftSchema.safeParse(makeDraft({ tags: Array.from({ length: 21 }, () => "t") })).success).toBe(false);
    expect(DraftSchema.safeParse(makeDraft({ title: { en: "x".repeat(5001), ar: "" } })).success).toBe(false);
    expect(DraftSchema.safeParse({ ...makeDraft(), status: "deleted" }).success).toBe(false);
  });
});

describe("analytics maths", () => {
  const now = new Date("2026-06-15T15:00:00Z");

  it("dailySeries: oldest first, today last, only the window, 85% of sales to the instructor", () => {
    const s = dailySeries(3, now, [new Date("2026-06-15T01:00:00Z"), new Date("2026-06-15T23:00:00Z"), new Date("2026-06-13T10:00:00Z"), new Date("2026-06-01T10:00:00Z")], [
      { at: new Date("2026-06-15T12:00:00Z"), cents: 5000 },
      { at: new Date("2026-06-14T12:00:00Z"), cents: 999 },
      { at: new Date("2026-05-01T12:00:00Z"), cents: 9999 },
    ]);
    expect(s.map((p) => p.day)).toEqual(["2026-06-13", "2026-06-14", "2026-06-15"]);
    expect(s.map((p) => p.enrollments)).toEqual([1, 0, 2]);
    expect(s.map((p) => p.revenue)).toEqual([0, 8.49, 42.5]); // 999 * 0.85 = 849.15 -> 849 cents
    expect(s[2]!.date).toBe("2026-06-15T00:00:00.000Z");
  });

  it("a 30 and a 90 day window have that many points", () => {
    expect(dailySeries(30, now, [], [])).toHaveLength(30);
    expect(dailySeries(90, now, [], [])).toHaveLength(90);
  });

  it("percent rounds and never divides by zero", () => {
    expect([percent(1, 3), percent(2, 3), percent(5, 5), percent(0, 0), percent(3, 0)]).toEqual([33, 67, 100, 0, 0]);
  });
});
