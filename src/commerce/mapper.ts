import type { Prisma } from "../generated/prisma/client.js";
import type { Localized } from "../lib/localized.js";
import { fromCents } from "../lib/money.js";
import type { Order } from "../schemas/learning.js";

export type OrderRow = Prisma.OrderGetPayload<{ include: { items: true } }>;

/** Database order -> the API `Order` (dollars; the items are the snapshot taken at purchase time). */
export const toOrder = (o: OrderRow): Order => ({
  id: o.id,
  createdAt: o.createdAt.toISOString(),
  // order items have no position column: sorted by course slug so a receipt always lists them the same way
  items: [...o.items].sort((a, b) => a.courseSlug.localeCompare(b.courseSlug)).map((i) => ({ slug: i.courseSlug, title: i.title as Localized, price: fromCents(i.priceCents) })),
  subtotal: fromCents(o.subtotalCents),
  discount: fromCents(o.discountCents),
  total: fromCents(o.totalCents),
  ...(o.coupon ? { coupon: o.coupon } : {}),
  cardBrand: o.cardBrand,
  cardLast4: o.cardLast4,
  status: o.status,
});
