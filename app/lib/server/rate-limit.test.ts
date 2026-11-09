import { describe, expect, test } from "bun:test";
import "./test-env";
import {
  allowTrustedSaleApproval,
  allowTrustedSaleRelay,
  createRateLimiter,
} from "./rate-limit";

describe("rate limit", () => {
  test("trusted-sale approvals and relayed transactions: 20 per member each, counted apart", () => {
    const member = "11111111-2222-4333-8444-555555555555";
    for (let i = 0; i < 20; i++)
      expect(allowTrustedSaleApproval(member)).toBe(true);
    expect(allowTrustedSaleApproval(member)).toBe(false);
    // Another member, and the relay's own budget, are untouched.
    expect(allowTrustedSaleApproval("other-member")).toBe(true);
    for (let i = 0; i < 20; i++)
      expect(allowTrustedSaleRelay(member)).toBe(true);
    expect(allowTrustedSaleRelay(member)).toBe(false);
  });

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
