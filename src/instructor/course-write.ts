import { courseSearchColumns } from "../catalog/search-columns.js";
import { publicWhere } from "../catalog/visibility.js";
import { Prisma } from "../generated/prisma/client.js";
import type { Localized } from "../lib/localized.js";
import { toCents } from "../lib/money.js";
import type { Tx } from "../lib/prisma.js";
import type { Course } from "../schemas/course.js";

const j = (v: unknown) => v as Prisma.InputJsonValue;

/** `instructors.courses` is the number of PUBLIC courses of that instructor. */
export async function recountCourses(db: Tx, instructorIds: string[]) {
  for (const id of new Set(instructorIds)) {
    await db.instructor.update({ where: { id }, data: { courses: await db.course.count({ where: { instructorId: id, ...publicWhere } }) } });
  }
}

/** The column values of a course row. Every course write goes through here so `searchText/searchMeta` stay right. */
export function courseData(course: Course, instructorName: Localized) {
  return {
    slug: course.slug,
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
    ...courseSearchColumns(course, instructorName),
    creditChannel: course.credit.channel,
    featured: course.featured,
    bestseller: course.bestseller,
    status: course.status,
    quiz: course.quiz ? j(course.quiz) : Prisma.DbNull,
  };
}

/** Upserts the course's sections and lessons and removes the ones that are gone (with learners' progress on them). */
export async function writeSections(db: Tx, course: Course) {
  const sectionIds = course.sections.map((s) => s.id);
  const lessonIds = course.sections.flatMap((s) => s.lessons.map((l) => l.id));
  for (const [si, s] of course.sections.entries()) {
    const sd = { courseId: course.id, position: si, title: j(s.title) };
    await db.section.upsert({ where: { id: s.id }, create: { id: s.id, ...sd }, update: sd });
  }
  for (const s of course.sections) {
    for (const [li, l] of s.lessons.entries()) {
      const ld = { sectionId: s.id, position: li, title: j(l.title), durationSec: l.durationSec, video: j(l.video), preview: l.preview, thumbnail: l.thumbnail ?? null };
      await db.lesson.upsert({ where: { id: l.id }, create: { id: l.id, ...ld }, update: ld });
    }
  }
  await db.lesson.deleteMany({ where: { section: { courseId: course.id }, id: { notIn: lessonIds } } });
  await db.section.deleteMany({ where: { courseId: course.id, id: { notIn: sectionIds } } });
}
