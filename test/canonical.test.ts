import { describe, expect, it } from "vitest";
import { canonical, sameValue } from "../src/admin/canonical.js";

describe("canonical equality (BACKEND_SPEC §8.1)", () => {
  it("ignores key order at every depth", () => {
    expect(sameValue({ a: 1, b: { c: [1, { y: 1, x: 2 }], d: null } }, { b: { d: null, c: [1, { x: 2, y: 1 }] }, a: 1 })).toBe(true);
  });

  it("ignores undefined properties, and treats a missing value like null", () => {
    expect(sameValue({ a: 1, b: undefined }, { a: 1 })).toBe(true);
    expect(sameValue(undefined, null)).toBe(true);
    expect(sameValue(null, { a: 1 })).toBe(false);
  });

  it("array order matters, and values are compared exactly", () => {
    expect(sameValue([1, 2], [2, 1])).toBe(false);
    expect(sameValue({ a: 1 }, { a: "1" })).toBe(false);
    expect(sameValue({ a: true }, true)).toBe(false);
  });

  it("sorts keys without relying on locale", () => {
    expect(Object.keys(canonical({ b: 1, B: 2, a: 3 }) as object)).toEqual(["B", "a", "b"]);
  });
});
