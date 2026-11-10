import "./test-env";
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import {
  allowClaimFeesPrepare,
  allowClaimFeesRelay,
  claimFeesInFlight,
} from "./claim-fees-runtime";

afterEach(() => {
  setSystemTime();
});

/** A member nobody has counted yet: the limiters live as long as the process. */
const newMember = () => crypto.randomUUID();

describe("the claim's rate limits", () => {
  test("ten prepared and ten relayed claims per member, counted apart", () => {
    const member = newMember();
    const other = newMember();
    for (let i = 0; i < 10; i++)
      expect(allowClaimFeesPrepare(member)).toBe(true);
    expect(allowClaimFeesPrepare(member)).toBe(false);
    // Another member, and the relay's own budget, are untouched.
    expect(allowClaimFeesPrepare(other)).toBe(true);
    for (let i = 0; i < 10; i++) expect(allowClaimFeesRelay(member)).toBe(true);
    expect(allowClaimFeesRelay(member)).toBe(false);
    expect(allowClaimFeesRelay(other)).toBe(true);
  });

  test("in ten minutes: then both start over", () => {
    const start = new Date("2026-11-10T12:00:00Z");
    setSystemTime(start);
    const member = newMember();
    for (const allow of [allowClaimFeesPrepare, allowClaimFeesRelay]) {
      for (let i = 0; i < 10; i++) expect(allow(member)).toBe(true);
      expect(allow(member)).toBe(false);
    }
    setSystemTime(new Date(start.getTime() + 10 * 60_000 - 1));
    expect(allowClaimFeesPrepare(member)).toBe(false);
    expect(allowClaimFeesRelay(member)).toBe(false);
    setSystemTime(new Date(start.getTime() + 10 * 60_000));
    expect(allowClaimFeesPrepare(member)).toBe(true);
    expect(allowClaimFeesRelay(member)).toBe(true);
  });
});

describe("one relayed claim per member at a time", () => {
  test("a second one is turned away until the first has ended; other members aren't held up", () => {
    const member = newMember();
    const other = newMember();
    expect(claimFeesInFlight.begin(member)).toBe(true);
    expect(claimFeesInFlight.begin(member)).toBe(false);
    expect(claimFeesInFlight.begin(other)).toBe(true);
    claimFeesInFlight.end(member);
    expect(claimFeesInFlight.begin(member)).toBe(true);
    // Ending twice, or what never began, changes nothing for anyone else.
    claimFeesInFlight.end(member);
    claimFeesInFlight.end(member);
    expect(claimFeesInFlight.begin(other)).toBe(false);
    claimFeesInFlight.end(other);
  });
});

describe("the claim's routes", () => {
  test("answer POST, and refuse another origin before any session, key or chain", async () => {
    const { POST: prepare } =
      await import("@/app/api/claim-fees/prepare/route");
    const { POST: relay } = await import("@/app/api/claim-fees/relay/route");
    for (const [post, body] of [
      [prepare, {}],
      [relay, { transaction: "AAAA" }],
    ] as const) {
      const response = await post(
        new Request("http://localhost:3002/api/claim-fees/x", {
          method: "POST",
          headers: {
            origin: "https://evil.example",
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        })
      );
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({
        error: {
          code: "forbidden",
          message: "Send claim requests from Bench's own page",
        },
      });
    }
  });
});
