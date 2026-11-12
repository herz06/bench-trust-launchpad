import "./test-env";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { Database } from "./db";
import {
  allowPublish,
  profileDependencies,
  PUBLISH_LIMIT,
} from "./profile-runtime";
import { TEST_APP_ORIGIN } from "./test-env";

/**
 * The publish route's wiring, as far as it goes without a database: the
 * limit, who counts as set up, the origin check, and what the route file
 * does. The route through these dependencies, against Postgres, is in
 * profile.test.ts.
 */

let errors: string[];
let spy: ReturnType<typeof spyOn>;
beforeEach(() => {
  errors = [];
  spy = spyOn(console, "error").mockImplementation((...line: unknown[]) => {
    errors.push(line.join(" "));
  });
});
afterEach(() => {
  spy.mockRestore();
});

/** A database that nothing may ask: whatever touches it fails. */
const untouchable = new Proxy(
  {},
  {
    get() {
      throw new Error("the database was asked");
    },
  }
) as Database;

describe("the limit per member", () => {
  test("10 in 10 minutes: a profile is published once", () => {
    expect(PUBLISH_LIMIT).toEqual({ limit: 10, windowMs: 10 * 60_000 });
    const member = crypto.randomUUID();
    for (let n = 0; n < 10; n++) expect(allowPublish(member)).toBe(true);
    expect(allowPublish(member)).toBe(false);
    expect(allowPublish(crypto.randomUUID())).toBe(true);
  });
});

describe("who asks", () => {
  test("nobody signed in is nobody, and the database isn't asked", async () => {
    const deps = profileDependencies({
      database: untouchable,
      sessionUser: async () => null,
    });
    expect(await deps.member()).toBeNull();
  });

  test("a member who hasn't finished signing up isn't set up, whatever the terms say: the database isn't asked for them", async () => {
    const deps = profileDependencies({
      database: untouchable,
      sessionUser: async () => ({
        id: "0b5e1c1e-0000-4000-8000-000000000001",
        xUserId: "x_lena",
        onboardedAt: null,
      }),
    });
    expect(await deps.member()).toEqual({
      id: "0b5e1c1e-0000-4000-8000-000000000001",
      xUserId: "x_lena",
      setUp: false,
    });
  });

  test("the origin is Bench's own", () => {
    const deps = profileDependencies({ database: untouchable });
    const from = (origin: string | null) =>
      new Request(`${TEST_APP_ORIGIN}/api/profile/publish`, {
        method: "POST",
        headers: origin === null ? {} : { origin },
      });
    expect(deps.sameOrigin(from(TEST_APP_ORIGIN))).toBe(true);
    for (const origin of ["https://evil.example", "null", null])
      expect(deps.sameOrigin(from(origin))).toBe(false);
  });
});

describe("the route file", () => {
  const ROOT = path.resolve(import.meta.dir, "../../..");
  const codeOf = (source: string) =>
    source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

  test("the one file under /api/profile hands every POST to its handler with this server's dependencies, and answers nothing of its own", () => {
    const found: string[] = [];
    const walk = (directory: string) => {
      for (const name of readdirSync(directory)) {
        const file = path.join(directory, name);
        if (statSync(file).isDirectory()) walk(file);
        else found.push(path.relative(ROOT, file).split(path.sep).join("/"));
      }
    };
    walk(path.join(ROOT, "app/api/profile"));
    expect(found).toEqual(["app/api/profile/publish/route.ts"]);

    const source = codeOf(readFileSync(path.join(ROOT, found[0]), "utf8"));
    expect(
      [...source.matchAll(/\breturn\b[^;]*;/g)].map(([statement]) =>
        statement.replace(/\s+/g, " ")
      )
    ).toEqual(["return handlePublishProfile(request, profileDependencies());"]);
    expect(
      [...source.matchAll(/export (?:async )?function ([A-Z]+)\b/g)].map(
        ([, name]) => name
      )
    ).toEqual(["POST"]);
    expect(/\bResponse\b/.test(source)).toBe(false);
    expect(source).toContain('export const dynamic = "force-dynamic";');
  });

  test("a POST from another page, or one that names no origin, is refused before any session or database", async () => {
    const { POST, dynamic } = await import("@/app/api/profile/publish/route");
    expect(dynamic).toBe("force-dynamic");
    for (const origin of ["https://evil.example", undefined]) {
      const response = await POST(
        new Request(`${TEST_APP_ORIGIN}/api/profile/publish`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(origin === undefined ? {} : { origin }),
          },
          body: "{}",
        })
      );
      expect(response.status).toBe(403);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect((await response.json()).error.code).toBe("forbidden");
    }
    expect(errors).toEqual([]);
  });
});
