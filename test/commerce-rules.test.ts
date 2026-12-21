// DB-free: pricing, card rules, request hashing and the anti-abuse limiters of the open forms.
import express from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { detectBrand, expiryValid, luhnValid, newOrderId, priceCart } from "../src/commerce/pricing.js";
import { canonicalJson, requestHash } from "../src/idempotency/index.js";
import { errorHandler } from "../src/middleware/error.js";
import { createLimiter } from "../src/middleware/rate-limit.js";
import { ContactBodySchema } from "../src/site/routes.js";

/** The frontend's priceCart (dollars), copied as the reference. */
function referencePrice(prices: number[], percent?: number) {
  const subtotal = Math.round(prices.reduce((a, b) => a + b, 0) * 100) / 100;
  const discount = percent ? Math.round(subtotal * percent) / 100 : 0;
  return { subtotal, discount, total: Math.round((subtotal - discount) * 100) / 100 };
}

describe("priceCart (cents) equals the frontend's priceCart (dollars)", () => {
  const catalog = [49.99, 59.99, 54.99, 39.99, 34.99, 44.99, 29.99, 24.99, 19.99];
  const carts: number[][] = [[], ...catalog.map((p) => [p])];
  for (const a of catalog) for (const b of catalog) carts.push([a, b]);
  for (const a of catalog) for (const b of catalog) for (const c of [19.99, 49.99]) carts.push([a, b, c]);

  it("for every 1, 2 and 3 course cart of the catalog prices, with and without WAVE10 / STUDENT20", () => {
    for (const prices of carts) {
      for (const percent of [0, 10, 20]) {
        const got = priceCart(prices.map((p) => Math.round(p * 100)), percent);
        const want = referencePrice(prices, percent);
        expect([got.subtotalCents / 100, got.discountCents / 100, got.totalCents / 100], `${prices} @${percent}%`).toEqual([want.subtotal, want.discount, want.total]);
      }
    }
  });

  it("rounds the discount to the cent and never goes negative", () => {
    expect(priceCart([4999], 10)).toEqual({ subtotalCents: 4999, discountCents: 500, totalCents: 4499 });
    expect(priceCart([4999, 2999], 20)).toEqual({ subtotalCents: 7998, discountCents: 1600, totalCents: 6398 });
    expect(priceCart([1000], 100).totalCents).toBe(0);
    expect(priceCart([], 10)).toEqual({ subtotalCents: 0, discountCents: 0, totalCents: 0 });
  });
});

describe("card rules", () => {
  it("brands", () => {
    expect(detectBrand("4242 4242 4242 4242")).toBe("visa");
    expect(detectBrand("5555555555554444")).toBe("mastercard");
    expect(detectBrand("2223003122003222")).toBe("mastercard");
    expect(detectBrand("378282246310005")).toBe("amex");
    expect(detectBrand("6011111111111117")).toBe("other");
  });

  it("Luhn: the test cards pass, a changed digit or a wrong length fails", () => {
    expect(luhnValid("4242 4242 4242 4242")).toBe(true);
    expect(luhnValid("4000000000000002")).toBe(true); // valid number: it is declined by the gateway, not rejected as invalid
    expect(luhnValid("4242 4242 4242 4243")).toBe(false);
    expect(luhnValid("4242")).toBe(false);
    expect(luhnValid("42424242424242424242")).toBe(false);
  });

  it("expiry is valid through the last day of its month", () => {
    const now = new Date(2027, 5, 15); // 15 June 2027
    expect([expiryValid("06/27", now), expiryValid("05/27", now), expiryValid("07/27", now), expiryValid("12/26", now)]).toEqual([true, false, true, false]);
    expect([expiryValid("13/30", now), expiryValid("00/30", now), expiryValid("6/30", now), expiryValid("2030", now)]).toEqual([false, false, false, false]);
  });

  it("order ids look like KW-<time><4 chars>", () => {
    expect(newOrderId(new Date("2026-06-15T12:00:00Z"), 0.123456)).toMatch(/^KW-[0-9A-Z]+$/);
    expect(newOrderId(new Date(), 0.5)).toHaveLength(newOrderId(new Date(), 0.9).length);
  });
});

describe("idempotency request hash", () => {
  it("is independent of key order and sensitive to everything else", () => {
    expect(canonicalJson({ b: 1, a: { d: [1, { y: 2, x: 1 }], c: undefined } })).toBe('{"a":{"d":[1,{"x":1,"y":2}]},"b":1}');
    const h = requestHash("POST", "/api/me/orders", { slugs: ["a"], coupon: "X" });
    expect(requestHash("POST", "/api/me/orders", { coupon: "X", slugs: ["a"] })).toBe(h);
    expect(requestHash("POST", "/api/me/orders", { slugs: ["b"], coupon: "X" })).not.toBe(h);
    expect(requestHash("PUT", "/api/me/orders", { slugs: ["a"], coupon: "X" })).not.toBe(h);
    expect(requestHash("POST", "/api/other", { slugs: ["a"], coupon: "X" })).not.toBe(h);
    expect(requestHash("POST", "/x", undefined)).toBe(requestHash("POST", "/x", null));
  });
});

describe("open forms: field caps and the three limiters", () => {
  it("contact fields have upper bounds", () => {
    const ok = { name: "Amira", email: "a@example.com", message: "A message long enough." };
    expect(ContactBodySchema.safeParse(ok).success).toBe(true);
    expect(ContactBodySchema.safeParse({ ...ok, name: "x".repeat(101) }).success).toBe(false);
    expect(ContactBodySchema.safeParse({ ...ok, message: "x".repeat(5001) }).success).toBe(false);
    expect(ContactBodySchema.safeParse({ ...ok, email: `${"x".repeat(250)}@e.com` }).success).toBe(false);
    expect(ContactBodySchema.safeParse({ ...ok, message: "short" }).success).toBe(false);
  });

  const emailOf = (req: express.Request) => String(req.body?.email ?? "").trim().toLowerCase();
  const appWith = (...limiters: express.RequestHandler[]) => {
    const a = express();
    a.use(express.json());
    a.post("/x", ...limiters, (_req, res) => void res.status(204).end());
    a.use(errorHandler);
    return a;
  };
  const post = (a: express.Express, email: string) => request(a).post("/x").send({ email });

  it("per-email: one address cannot be hit more than the limit, other addresses are unaffected", async () => {
    const a = appWith(createLimiter({ windowMs: 60_000, limit: 2, key: emailOf, skipInTest: false }));
    expect((await post(a, "victim@example.com")).status).toBe(204);
    expect((await post(a, "VICTIM@example.com ")).status).toBe(204); // same address, different spelling
    const blocked = await post(a, "victim@example.com");
    expect([blocked.status, blocked.body.error.code]).toEqual([429, "tooManyRequests"]);
    expect((await post(a, "someone-else@example.com")).status).toBe(204);
  });

  it("global: a flood from many different emails (and IPs) is capped as a whole", async () => {
    const a = appWith(createLimiter({ windowMs: 60_000, limit: 3, key: () => "contact", skipInTest: false }));
    for (let i = 0; i < 3; i++) expect((await post(a, `user${i}@example.com`)).status).toBe(204);
    expect((await post(a, "user99@example.com")).status).toBe(429);
  });
});
