import { TEST_APP_ORIGIN } from "./test-env";
import { describe, expect, test } from "bun:test";
import {
  allowOwnTrustLevel,
  ownTrustLevelDependencies,
} from "./trust-level-runtime";

/**
 * The member's own level route's wiring, as far as it goes without a session
 * or a database: a POST from Bench's own pages (its Origin, as every POST's:
 * same-origin.ts; the second review's H-20 moved the read from a GET, whose
 * URL carried the seal), and the limit per member. The handler's rules are
 * in trust-level-handlers.test.ts, the store's in trust-levels.test.ts.
 */

const read = (headers: Record<string, string>) =>
  ownTrustLevelDependencies.sameOrigin(
    new Request(`${TEST_APP_ORIGIN}/api/me/trusted-sale/level`, {
      method: "POST",
      headers,
    })
  );

describe("POST /api/me/trusted-sale/level's wiring", () => {
  test("a request from Bench's own page passes: its Origin, as a browser sends it with a POST", () => {
    expect(read({ origin: TEST_APP_ORIGIN })).toBe(true);
  });

  test("another site's page, another subdomain's, or a request without an Origin is refused", () => {
    expect(read({ origin: "https://evil.example" })).toBe(false);
    expect(read({ origin: `${TEST_APP_ORIGIN}.evil.example` })).toBe(false);
    expect(read({ "sec-fetch-site": "same-origin" })).toBe(false);
    expect(read({})).toBe(false);
  });

  test("60 requests a minute per member, each member counted alone", () => {
    const member = "55555555-5555-4555-8555-555555555555";
    for (let i = 0; i < 60; i++) expect(allowOwnTrustLevel(member)).toBe(true);
    expect(allowOwnTrustLevel(member)).toBe(false);
    expect(allowOwnTrustLevel("66666666-6666-4666-8666-666666666666")).toBe(
      true
    );
    expect(ownTrustLevelDependencies.allow).toBe(allowOwnTrustLevel);
  });
});
