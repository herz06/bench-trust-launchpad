import "./test-env";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  handlePublishProfile,
  type ProfileHandlerDependencies,
  type PublishMember,
} from "./profile-handlers";
import { TEST_APP_ORIGIN } from "./test-env";

/**
 * POST /api/profile/publish with its dependencies injected: every refusal,
 * in its order, with nothing asked beyond it; the answer; and what a
 * failure logs. The statement itself, against Postgres, is in
 * profile.test.ts.
 */

let errors: string[];
let spies: ReturnType<typeof spyOn>[];
beforeEach(() => {
  errors = [];
  spies = [
    spyOn(console, "error").mockImplementation((...line: unknown[]) => {
      errors.push(line.join(" "));
    }),
    ...(["log", "info", "warn", "debug"] as const).map((level) =>
      spyOn(console, level).mockImplementation(() => {
        throw new Error(`The route wrote to console.${level}`);
      })
    ),
  ];
});
afterEach(() => {
  for (const spy of spies) spy.mockRestore();
});

const LENA: PublishMember = {
  id: "0b5e1c1e-0000-4000-8000-000000000001",
  xUserId: "x_lena",
  setUp: true,
};
/** When Lena's profile was published: a time with milliseconds. */
const PUBLISHED = new Date("2026-11-12T09:30:15.789Z");
const PUBLISHED_SECONDS = Math.floor(PUBLISHED.getTime() / 1000);

/** A request to the route, from `origin` (none if null). */
function post(
  body: string | null = "{}",
  origin: string | null = TEST_APP_ORIGIN
): Request {
  return new Request(`${TEST_APP_ORIGIN}/api/profile/publish`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(origin === null ? {} : { origin }),
    },
    ...(body === null ? {} : { body }),
  });
}

/** Dependencies that note what was asked, with `overrides` in their place. */
function dependencies(overrides: Partial<ProfileHandlerDependencies> = {}) {
  const asked: string[] = [];
  const deps: ProfileHandlerDependencies = {
    sameOrigin: (request) => {
      asked.push("origin");
      return request.headers.get("origin") === TEST_APP_ORIGIN;
    },
    member: async () => {
      asked.push("member");
      return LENA;
    },
    isNetworkMember: async (member) => {
      asked.push(`network ${member.xUserId}`);
      return true;
    },
    allow: (memberId) => {
      asked.push(`allow ${memberId}`);
      return true;
    },
    publish: async (memberId) => {
      asked.push(`publish ${memberId}`);
      return PUBLISHED;
    },
    ...overrides,
  };
  return { deps, asked };
}

/** The answer's status, code and cache header, and what was asked for it. */
async function outcome(
  response: Response,
  asked: string[]
): Promise<{
  status: number;
  code: unknown;
  cache: string | null;
  asked: string[];
}> {
  const body = (await response.json()) as { error?: { code?: unknown } };
  return {
    status: response.status,
    code: body.error?.code,
    cache: response.headers.get("cache-control"),
    asked,
  };
}

describe("POST /api/profile/publish: who may", () => {
  test("a request from another page, or one that names no origin, is refused before the session is read", async () => {
    for (const origin of ["https://evil.example", "null", "", null]) {
      const { deps, asked } = dependencies();
      expect(
        await outcome(
          await handlePublishProfile(post("{}", origin), deps),
          asked
        )
      ).toEqual({
        status: 403,
        code: "forbidden",
        cache: "private, no-store",
        asked: ["origin"],
      });
    }
  });

  test("nobody signed in: 401, and nothing else is asked", async () => {
    const { deps, asked } = dependencies({
      member: async () => {
        asked.push("member");
        return null;
      },
    });
    expect(
      await outcome(await handlePublishProfile(post(), deps), asked)
    ).toEqual({
      status: 401,
      code: "signed_out",
      cache: "private, no-store",
      asked: ["origin", "member"],
    });
  });

  test("a session without a member's id is nobody's", async () => {
    const { deps, asked } = dependencies({
      member: async () => {
        asked.push("member");
        return { ...LENA, id: "" };
      },
    });
    expect(
      (await outcome(await handlePublishProfile(post(), deps), asked)).status
    ).toBe(401);
    expect(asked).toEqual(["origin", "member"]);
  });

  test("a member who hasn't finished signing up, or hasn't accepted the terms as they stand: 403 not_set_up, before the network is asked", async () => {
    const { deps, asked } = dependencies({
      member: async () => {
        asked.push("member");
        return { ...LENA, setUp: false };
      },
    });
    expect(
      await outcome(await handlePublishProfile(post(), deps), asked)
    ).toEqual({
      status: 403,
      code: "not_set_up",
      cache: "private, no-store",
      asked: ["origin", "member"],
    });
  });

  test("a member outside the network: 403 not_in_network, asked for this member's X account once the limit has counted them", async () => {
    const { deps, asked } = dependencies({
      isNetworkMember: async (member) => {
        asked.push(`network ${member.xUserId}`);
        return false;
      },
    });
    expect(
      await outcome(await handlePublishProfile(post(), deps), asked)
    ).toEqual({
      status: 403,
      code: "not_in_network",
      cache: "private, no-store",
      asked: ["origin", "member", `allow ${LENA.id}`, "network x_lena"],
    });
  });

  test("past the member's limit: 429, nothing published, and the network not even asked (the second review's H-14)", async () => {
    const { deps, asked } = dependencies({
      allow: (memberId) => {
        asked.push(`allow ${memberId}`);
        return false;
      },
    });
    expect(
      await outcome(await handlePublishProfile(post(), deps), asked)
    ).toEqual({
      status: 429,
      code: "rate_limited",
      cache: "private, no-store",
      asked: ["origin", "member", `allow ${LENA.id}`],
    });
  });

  test("a body over 16 KiB: 413, and nothing is published", async () => {
    const { deps, asked } = dependencies();
    expect(
      await outcome(
        await handlePublishProfile(
          post(JSON.stringify({ padding: "x".repeat(17_000) })),
          deps
        ),
        asked
      )
    ).toEqual({
      status: 413,
      code: "too_large",
      cache: "private, no-store",
      asked: ["origin", "member", `allow ${LENA.id}`, "network x_lena"],
    });
  });

  test("anything but an empty object is refused, after the limit has counted it, and nothing is published", async () => {
    for (const body of [
      null,
      "",
      "not json",
      "[]",
      "null",
      '"{}"',
      '{"memberId":"0b5e1c1e-0000-4000-8000-000000000002"}',
      '{"publish":true}',
    ]) {
      const { deps, asked } = dependencies();
      expect({
        body,
        ...(await outcome(await handlePublishProfile(post(body), deps), asked)),
      }).toEqual({
        body,
        status: 400,
        code: "bad_request",
        cache: "private, no-store",
        asked: ["origin", "member", `allow ${LENA.id}`, "network x_lena"],
      });
    }
  });
});

describe("POST /api/profile/publish: publishing", () => {
  test("the session's member is published, and the answer says when, in Unix seconds, and nothing else", async () => {
    const { deps, asked } = dependencies();
    const response = await handlePublishProfile(post(), deps);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toEqual({ publishedAt: PUBLISHED_SECONDS });
    expect(asked).toEqual([
      "origin",
      "member",
      `allow ${LENA.id}`,
      "network x_lena",
      `publish ${LENA.id}`,
    ]);
    expect(errors).toEqual([]);
  });

  test("a profile published before answers that first time, the same way", async () => {
    const before = new Date("2026-10-01T00:00:00.999Z");
    const { deps } = dependencies({ publish: async () => before });
    const response = await handlePublishProfile(post(), deps);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      publishedAt: Math.floor(before.getTime() / 1000),
    });
  });

  test("a member the database doesn't have is nobody: 401", async () => {
    for (const answer of [null, undefined, new Date(Number.NaN)]) {
      const { deps } = dependencies({
        publish: async () => answer as Date | null,
      });
      const response = await handlePublishProfile(post(), deps);
      expect(response.status).toBe(401);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
    }
  });

  test("a database that can't be read answers 503, logged as one fixed line without the error's text", async () => {
    const secret = "connect ECONNREFUSED postgres://bench:hunter2@db.internal";
    const failing = [
      { member: async () => Promise.reject(new Error(secret)) },
      { isNetworkMember: async () => Promise.reject(new Error(secret)) },
      { publish: async () => Promise.reject(new Error(secret)) },
      {
        allow: () => {
          throw new Error(secret);
        },
      },
    ] satisfies Partial<ProfileHandlerDependencies>[];
    for (const overrides of failing) {
      errors = [];
      const { deps } = dependencies(overrides);
      const response = await handlePublishProfile(post(), deps);
      expect(response.status).toBe(503);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      const text = await response.text();
      expect(JSON.parse(text).error.code).toBe("unavailable");
      expect(text).not.toContain("hunter2");
      expect(errors).toEqual(["[profile] publish failed"]);
    }
  });
});
