import { randomUUID } from "node:crypto";
import type { Viewer } from "../catalog/visibility.js";
import { ApiError } from "../lib/errors.js";
import { prisma } from "../lib/prisma.js";
import type { QaThread } from "../schemas/learning.js";

type Role = "student" | "instructor" | "admin";
type ThreadRow = NonNullable<Awaited<ReturnType<typeof findThread>>>;

const findThread = (id: string) => prisma.qaThread.findUnique({ where: { id }, include: { replies: { orderBy: [{ at: "asc" }, { id: "asc" }] }, course: true } });

const toThread = (t: Omit<ThreadRow, "course">): QaThread => ({
  id: t.id,
  courseSlug: t.courseSlug,
  lessonId: t.lessonId,
  author: t.author,
  text: t.text,
  at: t.at.toISOString(),
  replies: t.replies.map((r) => ({ id: r.id, author: r.author, role: r.role, text: r.text, at: r.at.toISOString() })),
  resolved: t.resolved,
});

/** Enrolled learners, the course's instructor and admins may read and write Q&A of a course. */
export async function canUseQa(viewer: Viewer, course: { slug: string; instructorId: string }) {
  if (!viewer) return false;
  if (viewer.isAdmin || (!!viewer.instructorId && viewer.instructorId === course.instructorId)) return true;
  return !!(await prisma.enrollment.findUnique({ where: { userId_courseSlug: { userId: viewer.userId, courseSlug: course.slug } } }));
}

async function courseWithLesson(slug: string, lessonId: string) {
  const course = await prisma.course.findUnique({ where: { slug } });
  if (!course) throw new ApiError("notFound", "Course not found");
  const lesson = await prisma.lesson.findFirst({ where: { id: lessonId, section: { courseId: course.id } }, select: { id: true } });
  if (!lesson) throw new ApiError("notFound", "Lesson not found in this course");
  return course;
}

/** Newest question first, replies oldest first. */
export async function listThreads(viewer: Viewer, slug: string, lessonId: string) {
  const course = await courseWithLesson(slug, lessonId);
  if (!(await canUseQa(viewer, course))) throw new ApiError("forbidden", "Join the course to see its questions");
  const rows = await prisma.qaThread.findMany({
    where: { courseSlug: slug, lessonId },
    orderBy: [{ at: "desc" }, { id: "desc" }],
    include: { replies: { orderBy: [{ at: "asc" }, { id: "asc" }] } },
  });
  return rows.map(toThread);
}

export async function askQuestion(viewer: Viewer, author: string, slug: string, lessonId: string, text: string) {
  const course = await courseWithLesson(slug, lessonId);
  if (!(await canUseQa(viewer, course))) throw new ApiError("forbidden", "Join the course to ask a question");
  const row = await prisma.qaThread.create({ data: { id: `qa-${randomUUID()}`, courseSlug: slug, lessonId, author, text }, include: { replies: true } });
  return toThread(row);
}

export async function reply(viewer: Viewer, author: string, role: Role, threadId: string, text: string) {
  const thread = await findThread(threadId);
  if (!thread) throw new ApiError("notFound", "Question not found");
  if (!(await canUseQa(viewer, thread.course))) throw new ApiError("forbidden", "Join the course to reply");
  const r = await prisma.qaReply.create({ data: { id: `qar-${randomUUID()}`, threadId, author, role, text } });
  return { id: r.id, author: r.author, role: r.role, text: r.text, at: r.at.toISOString() };
}
