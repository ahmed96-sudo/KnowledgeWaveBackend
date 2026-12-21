import { randomBytes } from "node:crypto";
import { destroyUserSessions } from "../auth/session.js";
import { hashPassword } from "../auth/password.js";
import { config } from "../config.js";
import { courseInclude, toCategory, toCourse, toReview } from "../catalog/mapper.js";
import { toOrder } from "../commerce/mapper.js";
import { dailySeries, percent } from "../instructor/analytics.js";
import { recountCourses } from "../instructor/course-write.js";
import { enroll } from "../learning/service.js";
import { getUserData } from "../learning/user-data.js";
import { Prisma, type AuditAction } from "../generated/prisma/client.js";
import { ApiError } from "../lib/errors.js";
import { sendMail } from "../lib/mail.js";
import { prisma, type Tx } from "../lib/prisma.js";
import { uniqueSlug } from "../lib/slug.js";
import type { Category, Course } from "../schemas/course.js";
import type { Coupon } from "../schemas/admin.js";
import { audited, listAudit, type AuditCtx } from "./audit.js";
import { toAccount } from "./snapshots.js";

type Role = "student" | "instructor" | "admin";
const run = <T>(tx: Tx | undefined, fn: (t: Tx) => Promise<T>) => (tx ? fn(tx) : prisma.$transaction(fn, { timeout: 20_000 }));

// ---------------------------------------------------------------- overview

export async function overview(now = new Date()) {
  const since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 29));
  const [roles, statuses, enrollmentTotal, orderTotal, enrolled, sales, recent] = await Promise.all([
    prisma.user.groupBy({ by: ["role"], where: { deletedAt: null }, _count: { _all: true } }),
    prisma.course.groupBy({ by: ["status"], where: { deletedAt: null }, _count: { _all: true } }),
    prisma.enrollment.count(),
    prisma.order.count(),
    prisma.enrollment.findMany({ where: { enrolledAt: { gte: since } }, select: { enrolledAt: true } }),
    prisma.order.findMany({ where: { status: "paid", createdAt: { gte: since } }, select: { createdAt: true, totalCents: true } }),
    listAudit(6),
  ]);
  const role = (r: Role) => roles.find((x) => x.role === r)?._count._all ?? 0;
  const status = (s: string) => statuses.find((x) => x.status === s)?._count._all ?? 0;
  const series = dailySeries(30, now, enrolled.map((e) => e.enrolledAt), sales.map((o) => ({ at: o.createdAt, cents: o.totalCents })), 1).map((p) => ({ ...p, revenue: Math.round(p.revenue) }));
  return {
    users: roles.reduce((n, r) => n + r._count._all, 0), students: role("student"), instructors: role("instructor"),
    courses: statuses.reduce((n, s) => n + s._count._all, 0), published: status("published"), drafts: status("draft"),
    enrollments: enrollmentTotal,
    revenue30: series.reduce((n, p) => n + p.revenue, 0), // gross: the 15% platform fee is not deducted here
    orders: orderTotal,
    series, recent,
  };
}

// ---------------------------------------------------------------- users

export async function listUsers() {
  const rows = await prisma.user.findMany({ orderBy: [{ createdAt: "asc" }, { id: "asc" }], include: { _count: { select: { enrollments: true, certificates: true } } } });
  return rows.map((u) => ({ ...toAccount(u), enrollments: u._count.enrollments, certificates: u._count.certificates }));
}

const accountOf = async (db: Tx, id: string) => {
  const acc = await db.user.findUnique({ where: { id } });
  if (!acc) throw new ApiError("notFound", "User not found");
  return acc;
};

export async function updateUser(ctx: AuditCtx, id: string, patch: { name: string; email: string; role: Role }) {
  const email = patch.email.trim().toLowerCase();
  try {
    await prisma.$transaction(async (tx) => {
      const acc = await accountOf(tx, id);
      if (id === ctx.actorId && patch.role !== "admin") throw new ApiError("forbidden", "You cannot change your own role");
      const clash = await tx.user.findUnique({ where: { email } });
      if (clash && clash.id !== id) throw new ApiError("emailTaken", "This email is already registered");

      let instructorId = acc.instructorId;
      if (patch.role === "instructor" && !instructorId) {
        const created = await uniqueSlug(patch.name, async (s) => !!(await tx.instructor.findUnique({ where: { id: s } })), "instructor");
        instructorId = created;
        await audited(tx, ctx, { table: "instructors", key: created, action: "create", entity: "instructor profile", summary: `Created instructor profile for ${patch.name}` }, () =>
          tx.instructor.create({
            data: { id: created, name: { en: patch.name, ar: patch.name }, headline: { en: "Instructor", ar: "مدرّب" }, bio: { en: "Instructor on KnowledgeWave.", ar: "مدرّب على KnowledgeWave." } },
          }),
        );
      }
      await audited(tx, ctx, { table: "accounts", key: id, action: "update", entity: "account", summary: `Updated ${acc.name}: ${patch.role !== acc.role ? `role → ${patch.role}` : "details"}` }, () =>
        tx.user.update({ where: { id }, data: { name: patch.name, email, role: patch.role, instructorId } }),
      );
    });
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") throw new ApiError("emailTaken", "This email is already registered");
    throw e;
  }
}

/** ban / unban / delete / restore: one flag on the account, audited; the person is signed out when they lose access. */
async function setAccountState(ctx: AuditCtx, id: string, what: "ban" | "unban" | "delete" | "restore") {
  if (id === ctx.actorId && (what === "ban" || what === "delete")) throw new ApiError("forbidden", "You cannot do this to your own account");
  const on = what === "ban" || what === "delete";
  const field = what === "ban" || what === "unban" ? "bannedAt" : "deletedAt";
  const words = { ban: "Banned", unban: "Unbanned", delete: "Deleted", restore: "Restored" }[what];
  await prisma.$transaction(async (tx) => {
    const acc = await accountOf(tx, id);
    await audited(tx, ctx, { table: "accounts", key: id, action: what as AuditAction, entity: "account", summary: `${words} ${acc.name}` }, () =>
      tx.user.update({ where: { id }, data: { [field]: on ? new Date() : null } }),
    );
  });
  if (on) await destroyUserSessions(id);
}
export const banUser = (ctx: AuditCtx, id: string) => setAccountState(ctx, id, "ban");
export const unbanUser = (ctx: AuditCtx, id: string) => setAccountState(ctx, id, "unban");
export const deleteUser = (ctx: AuditCtx, id: string) => setAccountState(ctx, id, "delete");
export const restoreUser = (ctx: AuditCtx, id: string) => setAccountState(ctx, id, "restore");

/** A random one-time password, emailed to the user (it is never stored in clear text, shown to the admin or audited). */
export async function resetPassword(ctx: AuditCtx, id: string) {
  const password = randomBytes(12).toString("base64url");
  const passwordHash = await hashPassword(password);
  await prisma.$transaction(async (tx) => {
    const acc = await accountOf(tx, id);
    await audited(tx, ctx, { table: "accounts", key: id, action: "update", entity: "account", summary: `Reset password for ${acc.name}` }, () => tx.user.update({ where: { id }, data: { passwordHash } }));
    // inside the transaction: if the email cannot be sent nothing changes
    await sendMail({
      to: acc.email,
      subject: "Your KnowledgeWave password was reset",
      text: `Hello ${acc.name},\n\nAn administrator reset your KnowledgeWave password.\n\nYour temporary password: ${password}\n\nSign in at ${config.FRONTEND_URL} and change it right away (Settings → Change password).\n`,
    });
  });
  await destroyUserSessions(id);
}

// ---------------------------------------------------------------- a learner's record

export async function userLearning(id: string) {
  await accountOf(prisma, id);
  const data = await getUserData(prisma, id);
  const courses = await prisma.course.findMany({ where: { slug: { in: data.enrollments.map((e) => e.slug) } }, include: courseInclude }); // deleted courses too
  const bySlug = new Map(courses.map((c) => [c.slug, c]));
  return {
    data,
    enrollments: data.enrollments.map((e) => {
      const row = bySlug.get(e.slug);
      const lessons = row ? row.sections.flatMap((s) => s.lessons) : [];
      const done = lessons.filter((l) => data.progress[l.id]?.completed).length;
      return { slug: e.slug, at: e.at, ...(row ? { course: toCourse(row) } : {}), progress: row ? percent(done, lessons.length) : 0 };
    }),
    orders: data.orders,
  };
}

/** One audited change of a learner's whole record. `mutate` runs after the learner's lock is taken. */
async function changeLearner(ctx: AuditCtx, userId: string, summary: string, action: AuditAction, mutate: (tx: Tx) => Promise<unknown>, opts: { tx?: Tx; missing?: "notFound" | "invalid" } = {}) {
  await run(opts.tx, async (tx) => {
    const acc = await tx.user.findUnique({ where: { id: userId } });
    if (!acc) throw new ApiError(opts.missing ?? "notFound", "User not found");
    await audited(tx, ctx, { table: "users", key: userId, action, entity: "learner data", summary: `${summary} (${acc.name})` }, () => mutate(tx));
  });
}

/** Removes enrollments and takes them off the courses' and instructors' student counters. */
async function removeEnrollments(tx: Tx, userId: string, slugs: string[]) {
  for (const slug of slugs) {
    if (!(await tx.enrollment.deleteMany({ where: { userId, courseSlug: slug } })).count) continue;
    const course = await tx.course.findUnique({ where: { slug }, select: { instructorId: true } });
    await tx.course.updateMany({ where: { slug, students: { gt: 0 } }, data: { students: { decrement: 1 } } });
    if (course) await tx.instructor.updateMany({ where: { id: course.instructorId, students: { gt: 0 } }, data: { students: { decrement: 1 } } });
  }
}

export const enrollUser = (ctx: AuditCtx, userId: string, slug: string) =>
  changeLearner(ctx, userId, `Enrolled in ${slug}`, "update", (tx) => enroll(userId, [slug], { isAdmin: true, tx }));

export const unenrollUser = (ctx: AuditCtx, userId: string, slug: string) =>
  changeLearner(ctx, userId, `Removed enrollment in ${slug}`, "update", (tx) => removeEnrollments(tx, userId, [slug])); // progress is kept

export const resetProgress = (ctx: AuditCtx, userId: string, slug: string) =>
  changeLearner(ctx, userId, `Reset progress in ${slug}`, "update", async (tx) => {
    const lessons = await tx.lesson.findMany({ where: { section: { course: { slug } } }, select: { id: true } });
    await tx.lessonProgress.deleteMany({ where: { userId, lessonId: { in: lessons.map((l) => l.id) } } });
    await tx.lastLesson.deleteMany({ where: { userId, courseSlug: slug } });
    await tx.certificate.deleteMany({ where: { userId, courseSlug: slug } });
    await tx.quizAttempt.deleteMany({ where: { userId, courseSlug: slug } });
    await tx.note.deleteMany({ where: { userId, courseSlug: slug } });
  });

// ---------------------------------------------------------------- orders

export async function listOrders() {
  const rows = await prisma.order.findMany({ orderBy: [{ createdAt: "desc" }, { id: "desc" }], include: { items: true, user: { select: { name: true } } } });
  return rows.map((o) => ({ ...toOrder(o), userId: o.userId, userName: o.user.name }));
}

/** Marks the order refunded and removes the access it granted, unless another paid order of that learner still covers the course. */
export const refundOrder = (ctx: AuditCtx, orderId: string, userId: string, tx?: Tx) =>
  changeLearner(
    ctx, userId, `Refunded order ${orderId}`, "refund",
    async (t) => {
      const order = await t.order.findFirst({ where: { id: orderId, userId }, include: { items: true } });
      if (!order || order.status === "refunded") throw new ApiError("invalid", "Order not found or already refunded");
      const others = await t.orderItem.findMany({ where: { order: { userId, status: "paid", id: { not: orderId } } }, select: { courseSlug: true } });
      const covered = new Set(others.map((i) => i.courseSlug));
      await t.order.update({ where: { id: orderId }, data: { status: "refunded" } });
      await removeEnrollments(t, userId, order.items.map((i) => i.courseSlug).filter((s) => !covered.has(s)));
    },
    { tx, missing: "invalid" },
  );

// ---------------------------------------------------------------- reviews

export async function listReviews() {
  const rows = await prisma.review.findMany({ orderBy: { position: "asc" }, include: { user: { select: { name: true } }, course: { select: { slug: true } } } });
  return rows.map((r) => ({ ...toReview(r), slug: r.course.slug, hidden: !!r.hiddenAt }));
}

/** Hiding does not recompute the course rating (it matches the frontend's behaviour). */
export const setReviewHidden = (ctx: AuditCtx, id: string, hidden: boolean) =>
  prisma.$transaction(async (tx) => {
    if (!(await tx.review.findUnique({ where: { id }, select: { id: true } }))) throw new ApiError("notFound", "Review not found");
    await audited(tx, ctx, { table: "hiddenReviews", key: id, action: hidden ? "delete" : "restore", entity: "review", summary: `${hidden ? "Hid" : "Restored"} review ${id}` }, () =>
      tx.review.update({ where: { id }, data: { hiddenAt: hidden ? new Date() : null } }),
    );
  });

// ---------------------------------------------------------------- courses

/** Drafts, archived and soft-deleted courses too. Quizzes (with their answers) stay out of the list. */
export async function listCourses(): Promise<Course[]> {
  return (await prisma.course.findMany({ orderBy: { position: "asc" }, include: courseInclude })).map((c) => toCourse(c));
}

async function courseChange(ctx: AuditCtx, slug: string, change: (c: { id: string; instructorId: string; title: { en: string } }) => { action: AuditAction; summary: string; data: Prisma.CourseUpdateInput }) {
  await prisma.$transaction(async (tx) => {
    const row = await tx.course.findUnique({ where: { slug }, select: { id: true, instructorId: true, title: true } });
    if (!row) throw new ApiError("notFound", "Course not found");
    const c = change({ ...row, title: row.title as { en: string } });
    await audited(tx, ctx, { table: "courses", key: slug, action: c.action, entity: "course", summary: c.summary }, async () => {
      await tx.course.update({ where: { id: row.id }, data: c.data });
      await recountCourses(tx, [row.instructorId]);
    });
  });
}

export const setFeatured = (ctx: AuditCtx, slug: string, featured: boolean) =>
  courseChange(ctx, slug, (c) => ({ action: "update", summary: `${featured ? "Featured" : "Unfeatured"} “${c.title.en}”`, data: { featured } }));

export const restoreCourse = (ctx: AuditCtx, slug: string) =>
  courseChange(ctx, slug, (c) => ({ action: "restore", summary: `Restored course “${c.title.en}”`, data: { deletedAt: null } }));

// ---------------------------------------------------------------- categories

export async function listCategories(): Promise<Category[]> {
  return (await prisma.category.findMany({ orderBy: { position: "asc" } })).map(toCategory);
}

const j = (v: unknown) => v as Prisma.InputJsonValue;

export const createCategory = (ctx: AuditCtx, cat: Omit<Category, "deletedAt">) =>
  prisma.$transaction(async (tx) => {
    if (await tx.category.findUnique({ where: { slug: cat.slug }, select: { slug: true } })) throw new ApiError("invalid", "A category with this slug already exists");
    await audited(tx, ctx, { table: "categories", key: cat.slug, action: "create", entity: "category", summary: `Created category “${cat.name.en}”` }, () =>
      tx.category.create({ data: { slug: cat.slug, name: j(cat.name), description: j(cat.description), icon: cat.icon } }),
    );
  });

export const updateCategory = (ctx: AuditCtx, slug: string, cat: Omit<Category, "deletedAt">) =>
  prisma.$transaction(async (tx) => {
    if (cat.slug !== slug) throw new ApiError("invalid", "The slug of a category cannot change");
    if (!(await tx.category.findUnique({ where: { slug }, select: { slug: true } }))) throw new ApiError("notFound", "Category not found");
    await audited(tx, ctx, { table: "categories", key: slug, action: "update", entity: "category", summary: `Updated category “${cat.name.en}”` }, () =>
      tx.category.update({ where: { slug }, data: { name: j(cat.name), description: j(cat.description), icon: cat.icon } }),
    );
  });

export const setCategoryDeleted = (ctx: AuditCtx, slug: string, deleted: boolean) =>
  prisma.$transaction(async (tx) => {
    const cat = await tx.category.findUnique({ where: { slug } });
    if (!cat) throw new ApiError("notFound", "Category not found");
    await audited(tx, ctx, { table: "categories", key: slug, action: deleted ? "delete" : "restore", entity: "category", summary: `${deleted ? "Deleted" : "Restored"} category “${(cat.name as { en: string }).en}”` }, () =>
      tx.category.update({ where: { slug }, data: { deletedAt: deleted ? new Date() : null } }),
    );
  });

// ---------------------------------------------------------------- coupons

export async function listCoupons(): Promise<Coupon[]> {
  return (await prisma.coupon.findMany({ orderBy: { code: "asc" } })).map((c) => ({ code: c.code, percent: c.percent, active: c.active, ...(c.deletedAt ? { deletedAt: c.deletedAt.toISOString() } : {}) }));
}

export const createCoupon = (ctx: AuditCtx, c: Omit<Coupon, "deletedAt">) =>
  prisma.$transaction(async (tx) => {
    if (await tx.coupon.findUnique({ where: { code: c.code } })) throw new ApiError("invalid", "This coupon code already exists");
    await audited(tx, ctx, { table: "coupons", key: c.code, action: "create", entity: "coupon", summary: `Created coupon ${c.code}` }, () => tx.coupon.create({ data: c }));
  });

export const updateCoupon = (ctx: AuditCtx, code: string, c: Omit<Coupon, "deletedAt">) =>
  prisma.$transaction(async (tx) => {
    if (c.code !== code) throw new ApiError("invalid", "The code of a coupon cannot change");
    if (!(await tx.coupon.findUnique({ where: { code } }))) throw new ApiError("notFound", "Coupon not found");
    await audited(tx, ctx, { table: "coupons", key: code, action: "update", entity: "coupon", summary: `Updated coupon ${code}` }, () => tx.coupon.update({ where: { code }, data: { percent: c.percent, active: c.active } }));
  });

export const setCouponDeleted = (ctx: AuditCtx, code: string, deleted: boolean) =>
  prisma.$transaction(async (tx) => {
    if (!(await tx.coupon.findUnique({ where: { code } }))) throw new ApiError("notFound", "Coupon not found");
    await audited(tx, ctx, { table: "coupons", key: code, action: deleted ? "delete" : "restore", entity: "coupon", summary: `${deleted ? "Deleted" : "Restored"} coupon ${code}` }, () =>
      tx.coupon.update({ where: { code }, data: { deletedAt: deleted ? new Date() : null } }),
    );
  });

// ---------------------------------------------------------------- Q&A

export async function deleteThread(id: string) {
  if (!(await prisma.qaThread.deleteMany({ where: { id } })).count) throw new ApiError("notFound", "Question not found");
}
