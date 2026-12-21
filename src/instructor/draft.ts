// Ported from the frontend's src/lib/builder/draft.ts (the frontend wins: keep the rules identical).
import { z } from "zod";
import { CourseStatusSchema, CourseSchema, type Course } from "../schemas/course.js";
import { LevelSchema, VideoSourceSchema, type VideoSource } from "../schemas/common.js";

/** A bilingual field in the builder: either language may be blank while editing. */
export type L = { en: string; ar: string };

const DraftL = z.object({ en: z.string().max(5000), ar: z.string().max(5000) });
const DraftLesson = z.object({
  id: z.string().min(1).max(100),
  title: DraftL,
  durationSec: z.number().finite().nonnegative().max(86_400),
  video: VideoSourceSchema,
  preview: z.boolean().default(false),
  thumbnail: z.string().max(300_000).optional(), // poster frame (data URL) of an uploaded video
});
const DraftSection = z.object({ id: z.string().min(1).max(100), title: DraftL, lessons: z.array(DraftLesson).max(200) });
const DraftQuestion = z.object({ id: z.string().min(1).max(100), q: DraftL, options: z.array(DraftL).max(10), answer: z.number().int() });

/** BACKEND_SPEC Appendix B: the body of POST/PUT /instructor/courses. */
export const DraftSchema = z.object({
  slug: z.string().optional(), // ignored on create (the server decides) and on update (it never changes)
  instructorId: z.string().min(1),
  title: DraftL,
  subtitle: DraftL,
  description: DraftL,
  category: z.string(),
  level: LevelSchema,
  language: z.enum(["en", "ar"]),
  price: z.number().finite().max(100_000),
  originalPrice: z.number().finite().max(100_000).optional(),
  tags: z.array(z.string().max(50)).max(20),
  outcomes: z.array(DraftL).max(20),
  requirements: z.array(DraftL).max(20),
  sections: z.array(DraftSection).max(50),
  quiz: z.array(DraftQuestion).max(100),
  status: CourseStatusSchema,
  thumbnail: z.string().max(300_000).optional(),
});
export type Draft = z.infer<typeof DraftSchema>;

const filled = (s: string) => s.trim().length > 0;
const either = (l: L) => filled(l.en) || filled(l.ar);

/** Bilingual fields may be filled in only one language; the other mirrors it so the UI never shows blanks. */
export const mirror = (l: L): L => {
  const en = l.en.trim(), ar = l.ar.trim();
  return { en: en || ar, ar: ar || en };
};

export const youtubeThumb = (id: string) => `https://img.youtube.com/vi/${id}/hqdefault.jpg`;

const validVideo = (v: VideoSource) => (v.type === "youtube" ? /^[\w-]{11}$/.test(v.id) : v.assetId.length > 0);

export type Step = "basics" | "curriculum" | "quiz" | "pricing";
export type Issue = { step: Step; key: string };

/**
 * `draft` level = the minimum needed to store the course safely (so a half-finished course can be saved);
 * `publish` level = everything a learner needs.
 */
export function validateDraft(d: Draft, level: "draft" | "publish"): Issue[] {
  const out: Issue[] = [];
  const add = (step: Step, key: string) => out.push({ step, key });
  const lessons = d.sections.flatMap((s) => s.lessons);

  if (!either(d.title)) add("basics", "title");
  if (!d.category) add("basics", "category");
  if (lessons.length === 0) add("curriculum", "noLessons");
  for (const l of lessons) {
    if (!either(l.title)) { add("curriculum", "lessonTitle"); break; }
  }
  for (const l of lessons) {
    if (!validVideo(l.video)) { add("curriculum", "lessonVideo"); break; }
  }
  for (const l of lessons) {
    if (!(l.durationSec > 0)) { add("curriculum", "lessonDuration"); break; }
  }
  for (const q of d.quiz) {
    const complete = either(q.q) && q.options.length === 4 && q.options.every(either) && q.answer >= 0 && q.answer <= 3;
    if (!complete) { add("quiz", "questionIncomplete"); break; }
  }
  if (d.price < 0 || Number.isNaN(d.price)) add("pricing", "price");
  if (d.originalPrice !== undefined && d.originalPrice < d.price) add("pricing", "originalPrice");

  if (level === "publish") {
    if (!(d.description.en.trim().length >= 20 || d.description.ar.trim().length >= 20)) add("basics", "description");
    if (!either(d.subtitle)) add("basics", "subtitle");
    if (!d.outcomes.some(either)) add("basics", "outcomes");
    if (d.sections.some((s) => s.lessons.length > 0 && !either(s.title))) add("curriculum", "sectionTitle");
  }
  return out;
}

/** A neutral SVG poster for courses whose first lesson has no frame yet. */
export function placeholderThumb(title: string): string {
  const letter = (title.trim()[0] ?? "K").toUpperCase().replace(/[<>&"']/g, "K");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="270"><rect width="480" height="270" fill="#164e88"/><text x="240" y="160" font-size="120" font-family="sans-serif" font-weight="700" fill="#e5f0f1" text-anchor="middle">${letter}</text></svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

/** What is kept from the stored course when it is edited (the draft never carries these). */
export type ExistingStats = { id: string; rating: number; ratingCount: number; students: number; featured: boolean; bestseller: boolean };

/**
 * Draft -> the Course that is stored and served (BACKEND_SPEC §7.1). Call validateDraft first: it assumes at least one lesson.
 * Mirrors languages, drops empty sections, guarantees a free preview, caps the YouTube preview at 3 minutes,
 * sums the duration, picks the thumbnail, keeps the statistics of an existing course. `slug` is decided by the caller.
 */
export function draftToCourse(d: Draft, opts: { slug: string; existing?: ExistingStats; creatorName: string; now?: Date }): Course {
  const now = opts.now ?? new Date();
  const sections = d.sections
    .filter((s) => s.lessons.length > 0)
    .map((s, i) => ({
      id: s.id,
      title: mirror(either(s.title) ? s.title : { en: `Section ${i + 1}`, ar: `القسم ${i + 1}` }),
      lessons: s.lessons.map((l) => ({ ...l, title: mirror(l.title), durationSec: Math.max(1, Math.round(l.durationSec)) })),
    }));
  const lessons = sections.flatMap((s) => s.lessons);
  const first = lessons[0]!;
  // Learners always get one free preview.
  if (!lessons.some((l) => l.preview)) first.preview = true;

  const thumbnail = d.thumbnail ?? (first.video.type === "youtube" ? youtubeThumb(first.video.id) : first.thumbnail ?? placeholderThumb(mirror(d.title).en));
  // The public preview is the first lesson, capped at three minutes.
  const preview: VideoSource =
    first.video.type === "youtube"
      ? { ...first.video, end: first.video.end ? Math.min(first.video.end, (first.video.start ?? 0) + 180) : (first.video.start ?? 0) + 180 }
      : first.video;

  const outcomes = d.outcomes.filter(either).map(mirror);
  return CourseSchema.parse({
    id: opts.existing?.id ?? `c-${opts.slug}`,
    slug: opts.slug,
    title: mirror(d.title),
    subtitle: mirror(d.subtitle).en ? mirror(d.subtitle) : mirror(d.title),
    description: mirror(d.description).en ? mirror(d.description) : mirror(d.title),
    category: d.category,
    instructorId: d.instructorId,
    level: d.level,
    language: d.language,
    price: d.price,
    originalPrice: d.originalPrice && d.originalPrice > d.price ? d.originalPrice : undefined,
    rating: opts.existing?.rating ?? 0,
    ratingCount: opts.existing?.ratingCount ?? 0,
    students: opts.existing?.students ?? 0,
    durationSec: lessons.reduce((n, l) => n + l.durationSec, 0),
    updatedAt: now.toISOString().slice(0, 10),
    thumbnail,
    previewVideo: preview,
    outcomes: outcomes.length ? outcomes : [{ en: "Learn the fundamentals", ar: "تعلّم الأساسيات" }],
    requirements: d.requirements.filter(either).map(mirror),
    tags: d.tags.map((t) => t.trim()).filter(Boolean),
    credit: { channel: opts.creatorName },
    featured: opts.existing?.featured ?? false,
    bestseller: opts.existing?.bestseller ?? false,
    sections,
    status: d.status,
    quiz: d.quiz.length ? d.quiz.map((q) => ({ id: q.id, q: mirror(q.q), options: q.options.map(mirror), answer: q.answer })) : undefined,
  });
}
