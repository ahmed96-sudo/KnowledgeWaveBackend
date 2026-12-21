import { publicWhere } from "../catalog/visibility.js";
import { ApiError } from "../lib/errors.js";
import { enrollIn, commit } from "../learning/service.js";
import { notify, texts } from "../learning/notify.js";
import { prisma, type Tx } from "../lib/prisma.js";
import { toOrder } from "./mapper.js";
import { authorizeCard } from "./payment.js";
import { CheckoutSchema, detectBrand, digitsOnly, newOrderId, priceCart, type CheckoutInput } from "./pricing.js";

const normalizeCode = (code: string) => code.trim().toUpperCase();

/** Unknown, inactive or deleted codes are all just "not found". */
export async function validateCoupon(code: string) {
  const c = await prisma.coupon.findFirst({ where: { code: normalizeCode(code), active: true, deletedAt: null } });
  if (!c) throw new ApiError("notFound", "Coupon not found");
  return { code: c.code, percent: c.percent };
}

/**
 * Mock checkout (BACKEND_SPEC §6.4): validate the card, price the cart from CURRENT prices (never trust the client),
 * create the order with a snapshot of titles and prices, enrol the learner, notify, settle. One transaction.
 */
export async function checkout(userId: string, input: { slugs: string[]; card: CheckoutInput; coupon?: string }, now = new Date(), tx?: Tx) {
  if (!CheckoutSchema.safeParse(input.card).success) throw new ApiError("cardInvalid", "The card details are not valid");
  authorizeCard(input.card);

  const { result: order, effects } = await commit(
    userId,
    now,
    async (ctx) => {
      const slugs = [...new Set(input.slugs)];
      const found = await ctx.tx.course.findMany({ where: { slug: { in: slugs }, ...publicWhere } });
      const bySlug = new Map(found.map((c) => [c.slug, c]));
      if (slugs.some((s) => !bySlug.has(s))) throw new ApiError("notFound", "One of the courses was not found");
      const courses = slugs.map((s) => bySlug.get(s)!);

      const owned = await ctx.tx.enrollment.findMany({ where: { userId, courseSlug: { in: slugs } }, select: { courseSlug: true } });
      if (owned.length) throw new ApiError("invalid", `You already own: ${owned.map((o) => o.courseSlug).join(", ")}`);

      let percent = 0;
      let code: string | null = null;
      if (input.coupon?.trim()) {
        const coupon = await ctx.tx.coupon.findFirst({ where: { code: normalizeCode(input.coupon), active: true, deletedAt: null } });
        if (!coupon) throw new ApiError("invalid", "This coupon is not valid");
        ({ percent, code } = coupon);
      }
      const price = priceCart(courses.map((c) => c.priceCents), percent);
      if (price.subtotalCents === 0) throw new ApiError("invalid", "Nothing to pay: free courses are enrolled directly");

      const row = await ctx.tx.order.create({
        data: {
          id: newOrderId(now),
          userId,
          createdAt: ctx.tick(),
          subtotalCents: price.subtotalCents,
          discountCents: price.discountCents,
          totalCents: price.totalCents,
          coupon: code,
          cardBrand: detectBrand(input.card.number),
          cardLast4: digitsOnly(input.card.number).slice(-4), // never the full number or the CVC
          status: "paid",
          items: { create: courses.map((c) => ({ courseSlug: c.slug, title: c.title as object, priceCents: c.priceCents })) },
        },
        include: { items: true },
      });
      await enrollIn(ctx, courses);
      await notify(ctx.tx, userId, "order", texts.order(row.id), ctx.tick());
      return row;
    },
    undefined,
    tx,
  );
  return { order: toOrder(order), effects };
}
