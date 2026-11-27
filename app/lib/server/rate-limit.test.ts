import { describe, expect, test } from "bun:test";
import "./test-env";
import {
  allowPullKeyApproval,
  allowPullKeyRelay,
  allowTrustedSaleApproval,
  allowTrustedSaleRelay,
  createInFlight,
  createRateLimiter,
  pullKeyRelayInFlight,
  trustedSaleRelayInFlight,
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

  test("Bench's approvals of a pull key: 10 per member, counted apart from the relay's", () => {
    const member = "33333333-4444-4555-8666-777777777777";
    for (let i = 0; i < 10; i++)
      expect(allowPullKeyApproval(member)).toBe(true);
    expect(allowPullKeyApproval(member)).toBe(false);
    expect(allowPullKeyApproval("another-member")).toBe(true);
    // The relay's budget is the relay's own.
    expect(allowPullKeyRelay(member)).toBe(true);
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

describe("one request per key at a time", () => {
  test("a second one is turned away until the first has ended; other keys aren't held up", () => {
    const inFlight = createInFlight();
    expect(inFlight.begin("a")).toBe(true);
    expect(inFlight.begin("a")).toBe(false);
    expect(inFlight.begin("b")).toBe(true);
    inFlight.end("a");
    expect(inFlight.begin("a")).toBe(true);
    // Ending twice, or what never began, changes nothing for anyone else.
    inFlight.end("a");
    inFlight.end("a");
    inFlight.end("never");
    expect(inFlight.begin("b")).toBe(false);
  });

  test("the pull-key relay and the trusted-sale relay each keep their own", () => {
    const member = "22222222-3333-4444-8555-666666666666";
    expect(pullKeyRelayInFlight.begin(member)).toBe(true);
    // The member's deposit doesn't wait for their passkey change.
    expect(trustedSaleRelayInFlight.begin(member)).toBe(true);
    expect(pullKeyRelayInFlight.begin(member)).toBe(false);
    expect(trustedSaleRelayInFlight.begin(member)).toBe(false);
    pullKeyRelayInFlight.end(member);
    trustedSaleRelayInFlight.end(member);
  });
});
