import type { Request } from "express";
import { randomUUID } from "node:crypto";
import { courseInclude, toCourse, toReview } from "../catalog/mapper.js";
import { courseSearchColumns } from "../catalog/search-columns.js";
import { publicWhere } from "../catalog/visibility.js";
import { Prisma } from "../generated/prisma/client.js";
import { ApiError } from "../lib/errors.js";
import type { Localized } from "../lib/localized.js";
import { toCents } from "../lib/money.js";
import { prisma, type Tx } from "../lib/prisma.js";
import { uniqueSlug } from "../lib/slug.js";
import { auth } from "../middleware/auth.js";
import type { Course, CourseStatus } from "../schemas/course.js";
import { INSTRUCTOR_SHARE, dailySeries, percent, round2, utcDay } from "./analytics.js";
import { releaseUnusedAssets, uploadedAssetIds } from "../uploads/service.js";
import { draftToCourse, validateDraft, type Draft, type Issue } from "./draft.js";

const j = (v: unknown) => v as Prisma.InputJsonValue;
const today = (now: Date) => now.toISOString().slice(0, 10);

/** Who is asking. Admins (real or acting) manage anything; instructors only their own courses. */
export type Actor = { id: string; name: string; instructorId: string | null; isAdmin: boolean; role: "student" | "instructor" | "admin" };

export function actorOf(req: Request): Actor {
  const a = auth(req);
  return {
    id: a.effectiveUser.id,
    name: a.effectiveUser.name,
    instructorId: a.effectiveUser.instructorId,
    role: a.effectiveUser.role,
    isAdmin: a.effectiveUser.role === "admin" || a.realUser.role === "admin",
  };
}

export const canManage = (actor: Actor, instructorId: string) => actor.isAdmin || (!!actor.instructorId && actor.instructorId === instructorId);

/** A non-deleted course the actor may edit: 404 if it does not exist, 403 if it is somebody else's. */
async function getManaged(actor: Actor, slug: string, db: Tx = prisma) {
  const row = await db.course.findFirst({ where: { slug, deletedAt: null }, include: courseInclude });
  if (!row) throw new ApiError("notFound", "Course not found");
  if (!canManage(actor, row.instructorId)) throw new ApiError("forbidden", "This is not your course");
  return row;
}

/** `instructors.courses` is the number of PUBLIC courses of that instructor. */
async function recountCourses(db: Tx, instructorIds: string[]) {
  for (const id of new Set(instructorIds)) {
    await db.instructor.update({ where: { id }, data: { courses: await db.course.count({ where: { instructorId: id, ...publicWhere } }) } });
  }
}

const nameOf = (l: Localized) => l.en || l.ar;

// ---------------------------------------------------------------- courses

export async function myCourses(actor: Actor) {
  if (!actor.instructorId) return [];
  const rows = await prisma.course.findMany({ where: { instructorId: actor.instructorId, deletedAt: null }, orderBy: { position: "asc" }, include: courseInclude });
  return rows.map((r) => toCourse(r, { includeQuiz: true }));
}

export async function getForEdit(actor: Actor, slug: string) {
  return toCourse(await getManaged(actor, slug), { includeQuiz: true });
}

/** Creates (no `slug`) or updates (existing `slug`) a course from the builder's draft. */
export async function saveCourse(actor: Actor, draft: Draft, opts: { slug?: string }, now = new Date(), tx?: Tx): Promise<Course> {
  const db = tx ?? prisma;
  const existing = opts.slug ? await getManaged(actor, opts.slug, db) : undefined;
  if (!actor.isAdmin && draft.instructorId !== actor.instructorId) throw new ApiError("forbidden", "You can only create courses for yourself");
  if (!actor.isAdmin && existing && draft.instructorId !== existing.instructorId) throw new ApiError("forbidden", "You cannot move a course to another instructor");
  const instructor = await db.instructor.findFirst({ where: { id: draft.instructorId, deletedAt: null } });
  if (!instructor) throw new ApiError("invalid", "Instructor not found");

  const issues: Issue[] = validateDraft(draft, draft.status === "published" ? "publish" : "draft");
  if (draft.category && !(await db.category.findFirst({ where: { slug: draft.category, deletedAt: null }, select: { slug: true } }))) issues.push({ step: "basics", key: "category" });
  for (const l of draft.sections.flatMap((s) => s.lessons)) {
    if (l.video.type !== "upload") continue;
    const asset = await db.asset.findUnique({ where: { id: l.video.assetId } });
    // an uploaded video must be a finished upload of this instructor (or of anyone, for an admin)
    if (!asset || asset.status !== "ready" || (!actor.isAdmin && asset.ownerUserId !== actor.id)) {
      issues.push({ step: "curriculum", key: "lessonVideo" });
      break;
    }
  }
  const unique = issues.filter((x, i) => issues.findIndex((y) => y.step === x.step && y.key === x.key) === i);
  if (unique.length) throw new ApiError("validation", "The course is not valid", unique);

  const slug = existing?.slug ?? (await uniqueSlug(draft.title.en || draft.title.ar, async (s) => !!(await db.course.findUnique({ where: { slug: s }, select: { id: true } })), "course"));
  const course = draftToCourse(draft, { slug, existing: existing ?? undefined, creatorName: nameOf(instructor.name as Localized), now });
  const sections = course.sections;
  const sectionIds = sections.map((s) => s.id);
  const lessonIds = sections.flatMap((s) => s.lessons.map((l) => l.id));

  // section and lesson ids are global: refuse ids that belong to another course
  const clash =
    (await db.section.count({ where: { id: { in: sectionIds }, courseId: { not: course.id } } })) +
    (await db.lesson.count({ where: { id: { in: lessonIds }, section: { courseId: { not: course.id } } } }));
  if (clash) throw new ApiError("invalid", "Some section or lesson ids are already used by another course");

  const data = {
    slug,
    title: j(course.title),
    subtitle: j(course.subtitle),
    description: j(course.description),
    categorySlug: course.category,
    instructorId: course.instructorId,
    level: course.level,
    language: course.language,
    priceCents: toCents(course.price),
    originalPriceCents: course.originalPrice === undefined ? null : toCents(course.originalPrice),
    rating: course.rating,
    ratingCount: course.ratingCount,
    students: course.students,
    durationSec: course.durationSec,
    updatedAt: course.updatedAt,
    thumbnail: course.thumbnail,
    previewVideo: j(course.previewVideo),
    outcomes: j(course.outcomes),
    requirements: j(course.requirements),
    tags: course.tags,
    ...courseSearchColumns(course, instructor.name as Localized),
    creditChannel: course.credit.channel,
    featured: course.featured,
    bestseller: course.bestseller,
    status: course.status,
    quiz: course.quiz ? j(course.quiz) : Prisma.DbNull,
  };
  if (existing) await db.course.update({ where: { id: course.id }, data });
  else await db.course.create({ data: { id: course.id, ...data } });

  for (const [si, s] of sections.entries()) {
    const sd = { courseId: course.id, position: si, title: j(s.title) };
    await db.section.upsert({ where: { id: s.id }, create: { id: s.id, ...sd }, update: sd });
  }
  for (const s of sections) {
    for (const [li, l] of s.lessons.entries()) {
      const ld = { sectionId: s.id, position: li, title: j(l.title), durationSec: l.durationSec, video: j(l.video), preview: l.preview, thumbnail: l.thumbnail ?? null };
      await db.lesson.upsert({ where: { id: l.id }, create: { id: l.id, ...ld }, update: ld });
    }
  }
  // lessons and sections removed in the builder disappear (and so does learners' progress on them)
  await db.lesson.deleteMany({ where: { section: { courseId: course.id }, id: { notIn: lessonIds } } });
  await db.section.deleteMany({ where: { courseId: course.id, id: { notIn: sectionIds } } });
  await recountCourses(db, [course.instructorId, ...(existing ? [existing.instructorId] : [])]);
  // videos this course used before and no course uses now are deleted (a soft delete elsewhere keeps them)
  if (existing) await releaseUnusedAssets(db, uploadedAssetIds(existing));

  const saved = await db.course.findUniqueOrThrow({ where: { id: course.id }, include: courseInclude });
  return toCourse(saved, { includeQuiz: true });
}

export async function setStatus(actor: Actor, slug: string, status: CourseStatus, now = new Date()) {
  const row = await getManaged(actor, slug);
  await prisma.course.update({ where: { id: row.id }, data: { status, updatedAt: today(now) } });
  await recountCourses(prisma, [row.instructorId]);
  return getForEdit(actor, slug);
}

/** Soft delete: learners who already enrolled keep access, and an admin can restore it. */
export async function deleteCourse(actor: Actor, slug: string, now = new Date()) {
  const row = await getManaged(actor, slug);
  await prisma.course.update({ where: { id: row.id }, data: { deletedAt: now } });
  await recountCourses(prisma, [row.instructorId]);
}

// ---------------------------------------------------------------- dashboard, students, analytics

export async function dashboard(actor: Actor, now = new Date()) {
  const rows = actor.instructorId
    ? await prisma.course.findMany({ where: { instructorId: actor.instructorId, deletedAt: null }, orderBy: { position: "asc" }, include: courseInclude })
    : [];
  const slugs = rows.map((r) => r.slug);
  const since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 29));

  const [enrollments, items, reviews, openQuestions] = await Promise.all([
    prisma.enrollment.findMany({ where: { courseSlug: { in: slugs } }, select: { userId: true, courseSlug: true, enrolledAt: true } }),
    prisma.orderItem.findMany({
      where: { courseSlug: { in: slugs }, order: { status: "paid", createdAt: { gte: since } } },
      select: { courseSlug: true, priceCents: true, order: { select: { createdAt: true } } },
    }),
    prisma.review.findMany({
      where: { courseId: { in: rows.map((r) => r.id) }, hiddenAt: null },
      orderBy: [{ date: "desc" }, { position: "desc" }],
      take: 5,
      include: { user: { select: { name: true } } },
    }),
    prisma.qaThread.count({ where: { courseSlug: { in: slugs }, resolved: false, replies: { none: { role: { in: ["instructor", "admin"] } } } } }),
  ]);

  const sales = items.map((i) => ({ at: i.order.createdAt, cents: i.priceCents }));
  const series = dailySeries(30, now, enrollments.map((e) => e.enrolledAt), sales);
  const perCourse = rows.map((row) => ({
    row,
    students: enrollments.filter((e) => e.courseSlug === row.slug).length,
    revenue30: Math.round(items.filter((i) => i.courseSlug === row.slug).reduce((n, i) => n + i.priceCents, 0) * INSTRUCTOR_SHARE) / 100,
  }));
  const rated = rows.filter((r) => r.ratingCount > 0);
  const ratingCount = rated.reduce((n, r) => n + r.ratingCount, 0);
  const byId = new Map(rows.map((r) => [r.id, r]));

  return {
    courses: rows.map((r) => toCourse(r)),
    totals: {
      students: new Set(enrollments.map((e) => e.userId)).size,
      revenue30: round2(series.reduce((n, p) => n + p.revenue, 0)),
      rating: ratingCount ? round2(rated.reduce((n, r) => n + r.rating * r.ratingCount, 0) / ratingCount) : 0,
      published: rows.filter((r) => r.status === "published").length,
      drafts: rows.filter((r) => r.status === "draft").length,
    },
    series,
    top: [...perCourse]
      .sort((a, b) => b.revenue30 - a.revenue30 || b.students - a.students)
      .slice(0, 5)
      .map(({ row, students, revenue30 }) => ({ course: toCourse(row), students, revenue30: round2(revenue30) })),
    recentReviews: reviews.map((r) => ({ ...toReview(r), courseTitle: byId.get(r.courseId)!.title as Localized, slug: byId.get(r.courseId)!.slug })),
    openQuestions,
  };
}

/** One row per learner per course: real learners only. */
export async function students(actor: Actor) {
  const rows = actor.instructorId
    ? await prisma.course.findMany({ where: { instructorId: actor.instructorId, deletedAt: null }, orderBy: { position: "asc" }, include: courseInclude })
    : [];
  const enrollments = await prisma.enrollment.findMany({
    where: { courseSlug: { in: rows.map((r) => r.slug) }, user: { deletedAt: null } },
    orderBy: { enrolledAt: "desc" },
    include: { user: { select: { id: true, name: true, email: true } } },
  });
  const userIds = [...new Set(enrollments.map((e) => e.userId))];
  const lessonsByCourse = new Map(rows.map((r) => [r.slug, new Set(r.sections.flatMap((s) => s.lessons.map((l) => l.id)))]));
  const [completed, lastDays] = await Promise.all([
    prisma.lessonProgress.findMany({ where: { completed: true, userId: { in: userIds }, lessonId: { in: [...lessonsByCourse.values()].flatMap((s) => [...s]) } }, select: { userId: true, lessonId: true } }),
    prisma.activityDay.groupBy({ by: ["userId"], where: { userId: { in: userIds } }, _max: { day: true } }),
  ]);
  const last = new Map(lastDays.map((d) => [d.userId, d._max.day]));

  return rows.flatMap((row) =>
    enrollments
      .filter((e) => e.courseSlug === row.slug)
      .map((e) => {
        const lessons = lessonsByCourse.get(row.slug)!;
        const done = completed.filter((c) => c.userId === e.userId && lessons.has(c.lessonId)).length;
        return {
          id: `${e.userId}:${row.slug}`,
          name: e.user.name,
          email: e.user.email,
          course: row.slug,
          courseTitle: row.title as Localized,
          progress: percent(done, lessons.size),
          lastActive: last.get(e.userId) ?? utcDay(e.enrolledAt),
          real: true as const,
        };
      }),
  );
}

export async function analytics(actor: Actor, slug: string, now = new Date()) {
  const row = await getManaged(actor, slug);
  const lessons = row.sections.flatMap((s) => s.lessons);
  const since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 89));
  const [enrollments, items, completed, ratings] = await Promise.all([
    prisma.enrollment.findMany({ where: { courseSlug: slug }, select: { userId: true, enrolledAt: true } }),
    prisma.orderItem.findMany({ where: { courseSlug: slug, order: { status: "paid", createdAt: { gte: since } } }, select: { priceCents: true, order: { select: { createdAt: true } } } }),
    prisma.lessonProgress.groupBy({
      by: ["lessonId"],
      where: { completed: true, lessonId: { in: lessons.map((l) => l.id) }, user: { enrollments: { some: { courseSlug: slug } } } },
      _count: { _all: true },
    }),
    prisma.review.groupBy({ by: ["rating"], where: { courseId: row.id, hiddenAt: null }, _count: { _all: true } }),
  ]);
  const done = new Map(completed.map((c) => [c.lessonId, c._count._all]));
  const stars = new Map(ratings.map((r) => [r.rating, r._count._all]));
  return {
    course: toCourse(row, { includeQuiz: true }),
    series: dailySeries(90, now, enrollments.map((e) => e.enrolledAt), items.map((i) => ({ at: i.order.createdAt, cents: i.priceCents }))),
    completion: lessons.map((l) => ({ lessonId: l.id, percent: percent(done.get(l.id) ?? 0, enrollments.length), title: l.title as Localized })),
    ratings: ([5, 4, 3, 2, 1] as const).map((s) => ({ stars: s, count: stars.get(s) ?? 0 })),
    students: enrollments.length,
  };
}

// ---------------------------------------------------------------- questions of my courses

export async function questions(actor: Actor) {
  const rows = actor.instructorId
    ? await prisma.course.findMany({ where: { instructorId: actor.instructorId, deletedAt: null }, include: courseInclude })
    : [];
  const bySlug = new Map(rows.map((r) => [r.slug, r]));
  const threads = await prisma.qaThread.findMany({
    where: { courseSlug: { in: rows.map((r) => r.slug) } },
    orderBy: [{ at: "desc" }, { id: "desc" }],
    include: { replies: { orderBy: [{ at: "asc" }, { id: "asc" }] } },
  });
  return threads.map((t) => {
    const course = bySlug.get(t.courseSlug)!;
    const lesson = course.sections.flatMap((s) => s.lessons).find((l) => l.id === t.lessonId);
    return {
      id: t.id,
      courseSlug: t.courseSlug,
      lessonId: t.lessonId,
      author: t.author,
      text: t.text,
      at: t.at.toISOString(),
      replies: t.replies.map((r) => ({ id: r.id, author: r.author, role: r.role, text: r.text, at: r.at.toISOString() })),
      resolved: t.resolved,
      courseTitle: course.title as Localized,
      ...(lesson ? { lessonTitle: lesson.title as Localized } : {}),
    };
  });
}

async function threadOf(actor: Actor, threadId: string, db: Tx = prisma) {
  const thread = await db.qaThread.findUnique({ where: { id: threadId }, include: { course: true } });
  if (!thread) throw new ApiError("notFound", "Question not found");
  if (!canManage(actor, thread.course.instructorId)) throw new ApiError("forbidden", "This is not your course");
  return thread;
}

export async function answerQuestion(actor: Actor, threadId: string, text: string) {
  await threadOf(actor, threadId);
  const r = await prisma.qaReply.create({
    data: { id: `qar-${randomUUID()}`, threadId, author: actor.name, role: actor.role === "admin" ? "admin" : "instructor", text },
  });
  return { id: r.id, author: r.author, role: r.role, text: r.text, at: r.at.toISOString() };
}

export async function setResolved(actor: Actor, threadId: string, resolved: boolean) {
  await threadOf(actor, threadId);
  await prisma.qaThread.update({ where: { id: threadId }, data: { resolved } });
}
