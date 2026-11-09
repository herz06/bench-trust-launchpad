import { describe, expect, test } from "bun:test";
import "./test-env";
import { createRateLimiter } from "./rate-limit";

describe("rate limit", () => {
  test("allows the limit per key and window, then refuses until the window ends", () => {
    let now = 1_000;
    const allow = createRateLimiter(3, 60_000, () => now);
    expect([allow("a"), allow("a"), allow("a"), allow("a")]).toEqual([
      true,
      true,
      true,
      false,
    ]);
    expect(allow("b")).toBe(true);
    now += 60_000;
    expect(allow("a")).toBe(true);
  });
});
