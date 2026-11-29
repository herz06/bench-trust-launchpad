import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import "./test-env";
import { TEST_APP_ORIGIN } from "./test-env";
import {
  handleTurnkeyRefusalReport,
  lineBudget,
  REFUSAL_REPORT_MAX_BYTES,
  type RefusalReportDependencies,
} from "./turnkey-refusal-report";

// POST /api/turnkey/refused (turnkey-refusal-report.ts; the verification
// round's N-01): a member's browser reporting Turnkey's refusal of its call.

const MEMBER = "11111111-1111-4111-8111-111111111111";
const SUB_ORG = "22222222-2222-4222-8222-222222222222";

function deps(overrides: Partial<RefusalReportDependencies> = {}) {
  const alerts: string[] = [];
  const asked: string[] = [];
  const dependencies: RefusalReportDependencies = {
    sameOrigin: (request) => request.headers.get("origin") === TEST_APP_ORIGIN,
    sessionUser: async () => ({ id: MEMBER }),
    allow: (memberId) => {
      asked.push(memberId);
      return true;
    },
    subOrganizationOf: async () => SUB_ORG,
    alert: (line) => alerts.push(line),
    ...overrides,
  };
  return { dependencies, alerts, asked };
}

const post = (body: string | undefined, origin = TEST_APP_ORIGIN) =>
  new Request(`${TEST_APP_ORIGIN}/api/turnkey/refused`, {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    ...(body === undefined ? {} : { body }),
  });

describe("a member's report of Turnkey's refusal", () => {
  test("is an alert naming the member and their sub-organization, answered 204, private", async () => {
    const { dependencies, alerts, asked } = deps();
    const response = await handleTurnkeyRefusalReport(
      post(JSON.stringify({ refusal: "rate", call: "signTransaction" })),
      dependencies
    );
    expect(response.status).toBe(204);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(alerts).toEqual([
      `[turnkey-alert] rate limited: signTransaction (browser); member ${MEMBER}, sub-organization ${SUB_ORG}`,
    ]);
    expect(asked).toEqual([MEMBER]);
    const quota = deps();
    await handleTurnkeyRefusalReport(
      post(JSON.stringify({ refusal: "quota", call: "fetchWallets" })),
      quota.dependencies
    );
    expect(quota.alerts).toEqual([
      `[turnkey-alert] over the signing quota: fetchWallets (browser); member ${MEMBER}, sub-organization ${SUB_ORG}`,
    ]);
  });

  test("another origin, no session, past the member's limit: refused before the body is read, nothing written", async () => {
    const body = JSON.stringify({ refusal: "rate", call: "signTransaction" });
    const cases: [Request, Partial<RefusalReportDependencies>, number][] = [
      [post(body, "https://evil.example"), {}, 403],
      [post(body), { sessionUser: async () => null }, 401],
      [post(body), { allow: () => false }, 429],
    ];
    for (const [request, overrides, status] of cases) {
      const { dependencies, alerts } = deps(overrides);
      const response = await handleTurnkeyRefusalReport(request, dependencies);
      expect(response.status).toBe(status);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(alerts).toEqual([]);
      expect(request.bodyUsed).toBe(false);
    }
  });

  test("anything but the two known words is refused, and a body over its cap is 413", async () => {
    for (const body of [
      undefined,
      "",
      "not json",
      "[]",
      "null",
      JSON.stringify({ refusal: "rate" }),
      JSON.stringify({ call: "signTransaction" }),
      JSON.stringify({ refusal: "busy", call: "signTransaction" }),
      JSON.stringify({ refusal: "rate", call: "exportWallet" }),
      JSON.stringify({ refusal: "rate", call: "signTransaction", member: "x" }),
      JSON.stringify({ refusal: ["rate"], call: "signTransaction" }),
    ]) {
      const { dependencies, alerts } = deps();
      const response = await handleTurnkeyRefusalReport(
        post(body),
        dependencies
      );
      expect(response.status).toBe(400);
      expect(alerts).toEqual([]);
    }
    const { dependencies, alerts } = deps();
    const large = await handleTurnkeyRefusalReport(
      post(
        JSON.stringify({
          refusal: "rate",
          call: "signTransaction",
          pad: "x".repeat(REFUSAL_REPORT_MAX_BYTES),
        })
      ),
      dependencies
    );
    expect(large.status).toBe(413);
    expect(alerts).toEqual([]);
  });

  test("a sub-organization that can't be read is said unknown; a session that can't be read is 503, nothing written", async () => {
    const unreadable = deps({
      subOrganizationOf: async () => {
        throw new Error("database down");
      },
    });
    const body = JSON.stringify({ refusal: "rate", call: "fetchWallets" });
    expect(
      (await handleTurnkeyRefusalReport(post(body), unreadable.dependencies))
        .status
    ).toBe(204);
    expect(unreadable.alerts[0]).toEndWith(
      `member ${MEMBER}, sub-organization unknown`
    );
    const down = deps({
      sessionUser: async () => {
        throw new Error("database down");
      },
    });
    const original = console.error;
    console.error = () => {};
    try {
      expect(
        (await handleTurnkeyRefusalReport(post(body), down.dependencies)).status
      ).toBe(503);
    } finally {
      console.error = original;
    }
    expect(down.alerts).toEqual([]);
  });

  test("whatever the body, the answer is never 5xx and only the two known words are ever written", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          fc.jsonValue().map((value) => JSON.stringify(value)),
          fc.string({ maxLength: 400 }),
          fc
            .record({
              refusal: fc.oneof(
                fc.constantFrom("rate", "quota"),
                fc.string({ maxLength: 10 })
              ),
              call: fc.oneof(
                fc.constantFrom("fetchWallets", "signTransaction"),
                fc.string({ maxLength: 10 })
              ),
            })
            .map((value) => JSON.stringify(value))
        ),
        async (body) => {
          const { dependencies, alerts } = deps();
          const response = await handleTurnkeyRefusalReport(
            post(body),
            dependencies
          );
          expect(response.status).toBeLessThan(500);
          for (const line of alerts)
            expect(line).toMatch(
              /^\[turnkey-alert\] (rate limited|over the signing quota): (fetchWallets|signTransaction) \(browser\); member [0-9a-f-]{36}, sub-organization [0-9a-f-]{36}$/
            );
        }
      ),
      { numRuns: 300 }
    );
  });
});

describe("the process's budget of report lines", () => {
  test("so many a minute; the next line after says how many were left out", () => {
    const written: string[] = [];
    let now = 0;
    const write = lineBudget(
      (line) => written.push(line),
      2,
      () => now
    );
    for (const line of ["a", "b", "c", "d"]) write(line);
    expect(written).toEqual(["a", "b"]);
    now += 60_000;
    write("e");
    write("f");
    expect(written).toEqual([
      "a",
      "b",
      "e (2 more not logged before this)",
      "f",
    ]);
    // A clock that went back starts a new minute.
    now -= 120_000;
    write("g");
    expect(written.at(-1)).toBe("g");
  });
});
