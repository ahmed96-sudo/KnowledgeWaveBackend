import { courseInclude, toCategory, toCourse } from "../catalog/mapper.js";
import { Prisma } from "../generated/prisma/client.js";
import { recountCourses, courseData, writeSections } from "../instructor/course-write.js";
import { getUserData } from "../learning/user-data.js";
import { ApiError } from "../lib/errors.js";
import type { Localized } from "../lib/localized.js";
import type { Tx } from "../lib/prisma.js";
import type { Category, Course } from "../schemas/course.js";
import type { Coupon } from "../schemas/admin.js";
import type { UserData } from "../schemas/learning.js";
import { lockLearner, replaceLearnerData } from "./learner.js";

/**
 * BACKEND_SPEC §8.1: every admin change is "set table[key] to a value". `readSnapshot` gives the current value of
 * one entry (null = it does not exist) and `applySnapshot` writes one back. Normal writes and reverts both read
 * snapshots through here, so what an audit entry says "after" is exactly what a later read produces.
 *
 * Deliberately NOT part of a snapshot, so unrelated activity never makes a revert conflict:
 *  - accounts: the password hash (no secrets in the audit log)
 *  - courses / instructors: the popularity counters (rating, ratingCount, students, courses), which move with every enrollment
 */
export const TABLES = ["courses", "categories", "instructors", "accounts", "coupons", "hiddenReviews", "users"] as const;
export type Table = (typeof TABLES)[number];
export const isTable = (t: string): t is Table => (TABLES as readonly string[]).includes(t);

export type CourseSnapshot = Omit<Course, "rating" | "ratingCount" | "students">;
export type InstructorSnapshot = { id: string; name: Localized; headline: Localized; bio: Localized; deletedAt?: string };
export type AccountSnapshot = { id: string; name: string; email: string; role: "student" | "instructor" | "admin"; instructorId?: string; createdAt: string; bannedAt?: string; deletedAt?: string };

export const toAccount = (u: { id: string; name: string; email: string; role: AccountSnapshot["role"]; instructorId: string | null; createdAt: Date; bannedAt: Date | null; deletedAt: Date | null }): AccountSnapshot => ({
  id: u.id,
  name: u.name,
  email: u.email,
  role: u.role,
  ...(u.instructorId ? { instructorId: u.instructorId } : {}),
  createdAt: u.createdAt.toISOString(),
  ...(u.bannedAt ? { bannedAt: u.bannedAt.toISOString() } : {}),
  ...(u.deletedAt ? { deletedAt: u.deletedAt.toISOString() } : {}),
});

export async function readSnapshot(db: Tx, table: Table, key: string): Promise<unknown> {
  switch (table) {
    case "courses": {
      const row = await db.course.findUnique({ where: { slug: key }, include: courseInclude });
      if (!row) return null;
      const { rating: _r, ratingCount: _c, students: _s, ...rest } = toCourse(row, { includeQuiz: true });
      return rest satisfies CourseSnapshot;
    }
    case "categories": {
      const row = await db.category.findUnique({ where: { slug: key } });
      return row ? toCategory(row) : null;
    }
    case "instructors": {
      const row = await db.instructor.findUnique({ where: { id: key } });
      if (!row) return null;
      return { id: row.id, name: row.name as Localized, headline: row.headline as Localized, bio: row.bio as Localized, ...(row.deletedAt ? { deletedAt: row.deletedAt.toISOString() } : {}) } satisfies InstructorSnapshot;
    }
    case "accounts": {
      const row = await db.user.findUnique({ where: { id: key } });
      return row ? toAccount(row) : null;
    }
    case "coupons": {
      const row = await db.coupon.findUnique({ where: { code: key } });
      return row ? ({ code: row.code, percent: row.percent, active: row.active, ...(row.deletedAt ? { deletedAt: row.deletedAt.toISOString() } : {}) } satisfies Coupon) : null;
    }
    case "hiddenReviews": {
      const row = await db.review.findUnique({ where: { id: key }, select: { hiddenAt: true } });
      return row?.hiddenAt ? true : null; // "not hidden" is the same as "no entry"
    }
    case "users": {
      if (!(await db.user.findUnique({ where: { id: key }, select: { id: true } }))) return null;
      return getUserData(db, key);
    }
  }
}

const when = (iso?: string) => (iso ? new Date(iso) : null);
const j = (v: unknown) => v as Prisma.InputJsonValue;

/** Writes `value` (null = remove / un-hide) as the new state of table[key]. A reference that no longer exists is a 409 `conflict`. */
export async function applySnapshot(db: Tx, table: Table, key: string, value: unknown): Promise<void> {
  try {
    await apply(db, table, key, value);
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && (e.code === "P2003" || e.code === "P2002")) {
      throw new ApiError("conflict", "This change can no longer be applied: something it refers to (or that refers to it) has changed");
    }
    throw e;
  }
}

async function apply(db: Tx, table: Table, key: string, value: unknown) {
  switch (table) {
    case "courses": {
      const existing = await db.course.findUnique({ where: { slug: key } });
      if (value === null) {
        if (!existing) return;
        await db.course.delete({ where: { id: existing.id } }); // sections, lessons and reviews go with it; learners block it (409)
        await recountCourses(db, [existing.instructorId]);
        return;
      }
      // the counters are not part of a snapshot: an existing course keeps its own
      const course = { ...(value as CourseSnapshot), rating: existing?.rating ?? 0, ratingCount: existing?.ratingCount ?? 0, students: existing?.students ?? 0 } as Course;
      const instructor = await db.instructor.findUnique({ where: { id: course.instructorId } });
      if (!instructor) throw new ApiError("conflict", "The instructor of this course no longer exists");
      const data = { ...courseData(course, instructor.name as Localized), deletedAt: when(course.deletedAt) };
      if (existing) await db.course.update({ where: { id: existing.id }, data });
      else await db.course.create({ data: { id: course.id, ...data } });
      await writeSections(db, course);
      await recountCourses(db, [course.instructorId, ...(existing ? [existing.instructorId] : [])]);
      return;
    }
    case "categories": {
      if (value === null) return void (await db.category.deleteMany({ where: { slug: key } }));
      const c = value as Category;
      const data = { name: j(c.name), description: j(c.description), icon: c.icon, deletedAt: when(c.deletedAt) };
      await db.category.upsert({ where: { slug: key }, create: { slug: key, ...data }, update: data });
      return;
    }
    case "instructors": {
      if (value === null) {
        // users.instructorId is ON DELETE SET NULL, so the database would NOT stop this: an instructor account would silently lose its profile
        if (await db.user.count({ where: { instructorId: key } })) throw new ApiError("conflict", "An account still uses this instructor profile");
        return void (await db.instructor.deleteMany({ where: { id: key } }));
      }
      const i = value as InstructorSnapshot;
      const data = { name: j(i.name), headline: j(i.headline), bio: j(i.bio), deletedAt: when(i.deletedAt) };
      await db.instructor.upsert({ where: { id: key }, create: { id: key, ...data }, update: data });
      return;
    }
    case "accounts": {
      if (value === null) throw new ApiError("invalid", "An account cannot be removed");
      const a = value as AccountSnapshot;
      await db.user.update({ where: { id: key }, data: { name: a.name, email: a.email, role: a.role, instructorId: a.instructorId ?? null, bannedAt: when(a.bannedAt), deletedAt: when(a.deletedAt) } });
      return;
    }
    case "coupons": {
      if (value === null) return void (await db.coupon.deleteMany({ where: { code: key } }));
      const c = value as Coupon;
      const data = { percent: c.percent, active: c.active, deletedAt: when(c.deletedAt) };
      await db.coupon.upsert({ where: { code: key }, create: { code: key, ...data }, update: data });
      return;
    }
    case "hiddenReviews": {
      if (!(await db.review.findUnique({ where: { id: key }, select: { id: true } }))) throw new ApiError("notFound", "Review not found");
      await db.review.update({ where: { id: key }, data: { hiddenAt: value === null ? null : new Date() } });
      return;
    }
    case "users": {
      if (value === null) throw new ApiError("invalid", "A learner record cannot be removed");
      await lockLearner(db, key);
      await replaceLearnerData(db, key, value as UserData);
      return;
    }
  }
}
