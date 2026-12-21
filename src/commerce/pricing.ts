import { z } from "zod";

// Ported from the frontend's src/lib/learning/card.ts and coupons.ts (the frontend wins).
export type CardBrand = "visa" | "mastercard" | "amex" | "other";

export const digitsOnly = (s: string) => s.replace(/\D/g, "");

export function detectBrand(number: string): CardBrand {
  const n = digitsOnly(number);
  if (/^4/.test(n)) return "visa";
  if (/^(5[1-5]|2[2-7])/.test(n)) return "mastercard";
  if (/^3[47]/.test(n)) return "amex";
  return "other";
}

/** Luhn checksum over 13 to 19 digits. */
export function luhnValid(number: string): boolean {
  const n = digitsOnly(number);
  if (n.length < 13 || n.length > 19) return false;
  let sum = 0;
  for (let i = 0; i < n.length; i++) {
    let d = Number(n[n.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

/** "MM/YY", valid through the last day of that month. */
export function expiryValid(value: string, now = new Date()): boolean {
  const m = /^(\d{2})\/(\d{2})$/.exec(value);
  if (!m) return false;
  const month = Number(m[1]);
  const year = 2000 + Number(m[2]);
  if (month < 1 || month > 12) return false;
  return new Date(year, month, 0, 23, 59, 59) >= now;
}

export const CheckoutSchema = z.object({
  name: z.string().min(2, { message: "nameShort" }),
  email: z.email({ message: "invalidEmail" }),
  number: z.string().refine(luhnValid, { message: "cardInvalid" }),
  expiry: z.string().refine((v) => expiryValid(v), { message: "expiryInvalid" }),
  cvc: z.string().regex(/^\d{3,4}$/, { message: "cvcInvalid" }),
});
export type CheckoutInput = z.infer<typeof CheckoutSchema>;

/** Stripe-style test number that is always declined. */
export const DECLINE_TEST_NUMBER = "4000000000000002";

/** Everything in integer cents. The discount is a percent of the subtotal, rounded to the cent. */
export function priceCart(itemCents: number[], percent = 0) {
  const subtotalCents = itemCents.reduce((a, b) => a + b, 0);
  const discountCents = Math.round((subtotalCents * percent) / 100);
  return { subtotalCents, discountCents, totalCents: subtotalCents - discountCents };
}

/** "KW-" + time-based base36 + 4 random characters. */
export function newOrderId(now: Date, random = Math.random()): string {
  return `KW-${Math.floor(now.getTime() / 1000).toString(36).toUpperCase()}${random.toString(36).slice(2, 6).toUpperCase().padEnd(4, "0")}`;
}
