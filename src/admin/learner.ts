import { randomUUID } from "node:crypto";
import type { Prisma } from "../generated/prisma/client.js";
import { toCents } from "../lib/money.js";
import type { Tx } from "../lib/prisma.js";
import type { UserData } from "../schemas/learning.js";

const json = (v: unknown) => v as Prisma.InputJsonValue;
const date = (iso: string) => new Date(iso);

/** One learner at a time: the same lock `commit()` takes, so a revert never interleaves with their own actions. */
export const lockLearner = (db: Tx, userId: string) => db.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${userId}))`;

/**
 * Makes the learner's stored data equal `data` (a snapshot taken by `getUserData`). Used by reverts of "users" entries.
 * Rows that point to something that no longer exists (a deleted lesson) are skipped. Enrollment counters follow the
 * enrollments that appear or disappear; review ratings are NOT recomputed (like hiding a review).
 */
export async function replaceLearnerData(db: Tx, userId: string, data: UserData) {
  const where = { userId };
  const user = await db.user.findUniqueOrThrow({ where: { id: userId } });
  const had = (await db.enrollment.findMany({ where, select: { courseSlug: true } })).map((e) => e.courseSlug);

  const slugs = [...new Set([...data.enrollments.map((e) => e.slug), ...data.wishlist, ...Object.keys(data.lastLesson), ...Object.keys(data.reviews), ...data.certificates.map((c) => c.courseSlug)])];
  const courses = await db.course.findMany({ where: { slug: { in: slugs } }, select: { id: true, slug: true, instructorId: true } });
  const courseBySlug = new Map(courses.map((c) => [c.slug, c]));
  const lessonIds = new Set((await db.lesson.findMany({ where: { id: { in: [...Object.keys(data.progress), ...Object.values(data.lastLesson)] } }, select: { id: true } })).map((l) => l.id));
  const known = (slug: string) => courseBySlug.has(slug);

  await Promise.all([
    db.enrollment.deleteMany({ where }), db.lessonProgress.deleteMany({ where }), db.lastLesson.deleteMany({ where }), db.note.deleteMany({ where }),
    db.wishlist.deleteMany({ where }), db.order.deleteMany({ where }), db.quizAttempt.deleteMany({ where }), db.xpEvent.deleteMany({ where }),
    db.badgeAwarded.deleteMany({ where }), db.notification.deleteMany({ where }), db.certificate.deleteMany({ where }), db.activityDay.deleteMany({ where }),
  ]);

  await db.enrollment.createMany({ data: data.enrollments.filter((e) => known(e.slug)).map((e) => ({ userId, courseSlug: e.slug, enrolledAt: date(e.at) })) });
  await db.lessonProgress.createMany({
    data: Object.entries(data.progress).filter(([id]) => lessonIds.has(id)).map(([lessonId, p]) => ({ userId, lessonId, completed: p.completed, positionSec: p.positionSec, completedAt: p.completedAt ? date(p.completedAt) : null })),
  });
  await db.lastLesson.createMany({ data: Object.entries(data.lastLesson).filter(([slug, id]) => known(slug) && lessonIds.has(id)).map(([courseSlug, lessonId]) => ({ userId, courseSlug, lessonId })) });
  await db.note.createMany({ data: data.notes.map((n) => ({ id: n.id, userId, courseSlug: n.courseSlug, lessonId: n.lessonId, atSec: n.atSec, text: n.text, createdAt: date(n.createdAt) })) });
  const base = Date.now(); // the wishlist keeps its order through the addedAt column
  await db.wishlist.createMany({ data: data.wishlist.filter(known).map((courseSlug, i) => ({ userId, courseSlug, addedAt: new Date(base + i) })) });
  for (const o of data.orders) {
    await db.order.create({
      data: {
        id: o.id, userId, createdAt: date(o.createdAt), subtotalCents: toCents(o.subtotal), discountCents: toCents(o.discount), totalCents: toCents(o.total),
        coupon: o.coupon ?? null, cardBrand: o.cardBrand, cardLast4: o.cardLast4, status: o.status,
        items: { create: o.items.map((i) => ({ courseSlug: i.slug, title: json(i.title), priceCents: toCents(i.price) })) },
      },
    });
  }
  await db.quizAttempt.createMany({ data: data.quizAttempts.map((a) => ({ id: a.id, userId, courseSlug: a.courseSlug, score: a.score, total: a.total, passed: a.passed, at: date(a.at), durationSec: a.durationSec, answers: a.answers })) });
  await db.xpEvent.createMany({ data: data.xpEvents.map((e) => ({ id: e.id, userId, type: e.type, amount: e.amount, at: date(e.at), refId: e.refId ?? null })) });
  await db.badgeAwarded.createMany({ data: Object.entries(data.badges).map(([badgeId, at]) => ({ userId, badgeId, awardedAt: date(at) })) });
  await db.notification.createMany({ data: data.notifications.map((n) => ({ id: n.id, userId, kind: n.kind, title: json(n.title), body: json(n.body), at: date(n.at), read: n.read })) });
  await db.certificate.createMany({ data: data.certificates.filter((c) => known(c.courseSlug)).map((c) => ({ id: c.id, userId, courseSlug: c.courseSlug, issuedAt: date(c.issuedAt) })) });
  await db.activityDay.createMany({ data: Object.entries(data.activity).map(([day, seconds]) => ({ userId, day, seconds })) });
  const s = { ...data.settings, bio: data.bio };
  await db.userSettings.upsert({ where: { userId }, create: { userId, ...s }, update: s });

  // reviews are updated in place (their id and hidden state stay), those no longer in the record are removed
  const mine = Object.keys(data.reviews).filter(known);
  await db.review.deleteMany({ where: { userId, course: { slug: { notIn: mine } } } });
  for (const slug of mine) {
    const r = data.reviews[slug]!;
    const course = courseBySlug.get(slug)!;
    const text = r.comment.trim() || "—"; // a Localized comment cannot be empty
    const row = { rating: r.rating, comment: { en: text, ar: text }, date: r.date };
    await db.review.upsert({
      where: { userId_courseId: { userId, courseId: course.id } },
      create: { id: `r-${randomUUID()}`, courseId: course.id, userId, author: { en: user.name, ar: user.name }, ...row },
      update: row,
    });
  }

  // counters follow the enrollments that appeared or disappeared
  const now = new Set(data.enrollments.filter((e) => known(e.slug)).map((e) => e.slug));
  const instructorOf = async (slug: string) => (await db.course.findUnique({ where: { slug }, select: { instructorId: true } }))?.instructorId;
  for (const slug of now) {
    if (had.includes(slug)) continue;
    await db.course.update({ where: { slug }, data: { students: { increment: 1 } } });
    await db.instructor.update({ where: { id: courseBySlug.get(slug)!.instructorId }, data: { students: { increment: 1 } } });
  }
  for (const slug of had) {
    if (now.has(slug)) continue;
    await db.course.updateMany({ where: { slug, students: { gt: 0 } }, data: { students: { decrement: 1 } } });
    const id = await instructorOf(slug);
    if (id) await db.instructor.updateMany({ where: { id, students: { gt: 0 } }, data: { students: { decrement: 1 } } });
  }
}
