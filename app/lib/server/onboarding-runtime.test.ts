import "./test-env";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import { TERMS_VERSION } from "../onboarding/terms";
import { OnboardingError } from "./onboarding";
import type { OnboardingAction } from "./onboarding-handlers";
import {
  allowOnboarding,
  ONBOARDING_LIMITS,
  onboardingDependencies,
} from "./onboarding-runtime";
import { limitersFollowSystemTime } from "./test-clock";
import { TEST_APP_ORIGIN } from "./test-env";
import { NO_MAIL_SERVER } from "./mail-domain";

/**
 * The sign-up routes' wiring, as far as it goes without a database: the
 * limits, the origin check, and what each route file does. A whole sign-up
 * through these dependencies, against Postgres, is in onboarding.test.ts.
 */

const MINUTE = 60_000;
const ACTIONS: OnboardingAction[] = ["state", "terms", "profile", "confirm"];

let errors: string[];
let spy: ReturnType<typeof spyOn>;
let undoClock: () => void;
beforeEach(() => {
  undoClock = limitersFollowSystemTime();
  errors = [];
  spy = spyOn(console, "error").mockImplementation((...line: unknown[]) => {
    errors.push(line.join(" "));
  });
});
afterEach(() => {
  undoClock();
  spy.mockRestore();
  setSystemTime();
});

/** A member nobody has counted yet: the limiters live as long as the process. */
const newMember = () => crypto.randomUUID();

describe("each route's limit per member", () => {
  test("is the one decided for it", () => {
    expect(ONBOARDING_LIMITS).toEqual({
      state: { limit: 120, windowMs: 10 * MINUTE },
      terms: { limit: 10, windowMs: 10 * MINUTE },
      // Each can send a mail to an address the member typed.
      profile: { limit: 10, windowMs: 60 * MINUTE },
      confirm: { limit: 30, windowMs: 10 * MINUTE },
    });
  });

  test("so many requests in its time, then no more until the time is up", () => {
    const start = new Date("2026-11-11T12:00:00Z");
    for (const action of ACTIONS) {
      const { limit, windowMs } = ONBOARDING_LIMITS[action];
      const member = newMember();
      setSystemTime(start);
      for (let n = 0; n < limit; n++)
        expect(allowOnboarding(member, action)).toBe(true);
      expect(allowOnboarding(member, action)).toBe(false);
      setSystemTime(new Date(start.getTime() + windowMs - 1));
      expect(allowOnboarding(member, action)).toBe(false);
      setSystemTime(new Date(start.getTime() + windowMs));
      expect(allowOnboarding(member, action)).toBe(true);
    }
  });

  test("counted per member and per route: one member's requests take nothing from another's, or from their own other routes", () => {
    const member = newMember();
    const other = newMember();
    for (const action of ACTIONS) {
      const { limit } = ONBOARDING_LIMITS[action];
      for (let n = 0; n < limit; n++) allowOnboarding(member, action);
      expect(allowOnboarding(member, action)).toBe(false);
      expect(allowOnboarding(other, action)).toBe(true);
      // The routes after this one are still open to the same member.
      for (const later of ACTIONS.slice(ACTIONS.indexOf(action) + 1)) {
        const fresh = newMember();
        for (let n = 0; n < ONBOARDING_LIMITS[action].limit; n++)
          allowOnboarding(fresh, action);
        expect(allowOnboarding(fresh, later)).toBe(true);
      }
    }
  });

  test("the routes' dependencies ask exactly these limits", () => {
    const deps = onboardingDependencies();
    const member = newMember();
    for (let n = 0; n < ONBOARDING_LIMITS.profile.limit; n++)
      expect(deps.allow(member, "profile")).toBe(true);
    expect(deps.allow(member, "profile")).toBe(false);
    expect(allowOnboarding(member, "profile")).toBe(false);
  });
});

describe("the routes' dependencies", () => {
  test("take Bench's own origin for a POST and no other", () => {
    const { sameOrigin } = onboardingDependencies();
    const from = (origin?: string) =>
      new Request(`${TEST_APP_ORIGIN}/api/onboarding/terms`, {
        method: "POST",
        headers: origin === undefined ? {} : { origin },
      });
    expect(sameOrigin(from(TEST_APP_ORIGIN))).toBe(true);
    for (const origin of [
      undefined,
      "null",
      "https://evil.example",
      `${TEST_APP_ORIGIN}.evil.example`,
      TEST_APP_ORIGIN.replace("http:", "https:"),
    ])
      expect(sameOrigin(from(origin))).toBe(false);
  });

  test("are signing up's own steps: each refuses what it refuses before the database is asked", async () => {
    const deps = onboardingDependencies();
    const member = newMember();
    const refusal = async (call: Promise<unknown>) => {
      const error = await call.then(
        () => null,
        (thrown: unknown) => thrown
      );
      expect(error).toBeInstanceOf(OnboardingError);
      return (error as OnboardingError).code;
    };
    expect(await refusal(deps.acceptTerms(member, "another-version"))).toBe(
      "terms_changed"
    );
    expect(await refusal(deps.acceptTerms("not-an-id", TERMS_VERSION))).toBe(
      "signed_out"
    );
    expect(
      await refusal(
        deps.startSignUp(
          member,
          {
            benchHandle: "lena.k",
            name: "Lena K.",
            email: "nowhere",
          },
          null
        )
      )
    ).toBe("invalid_email");
    expect(await refusal(deps.confirmSignUp(member, "48291"))).toBe(
      "bad_request"
    );
    expect(await deps.state("not-an-id")).toBeNull();
  });
});

describe("an address whose domain has no mail server (the verification round's N-06)", () => {
  test("is refused at the email step, in plain words, before the passkeys, the database or a mail are asked", async () => {
    const asked: string[] = [];
    const deps = onboardingDependencies({
      // Nothing past the refusal may be reached.
      database: new Proxy(
        {},
        {
          get() {
            throw new Error("the database was asked");
          },
        }
      ) as never,
      mailDomain: async (address) => {
        asked.push(address);
        return "no_mail";
      },
    });
    const error = await deps
      .startSignUp(
        newMember(),
        {
          benchHandle: "lena.k",
          name: "Lena K.",
          email: "lena@nomail.example",
        },
        null
      )
      .catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(OnboardingError);
    expect([
      (error as OnboardingError).code,
      (error as OnboardingError).status,
      (error as OnboardingError).message,
    ]).toEqual(["invalid_email", 400, NO_MAIL_SERVER]);
    expect(asked).toEqual(["lena@nomail.example"]);
  });

  test("one DNS couldn't say anything of is taken, as one with a mail server", async () => {
    for (const verdict of ["mail", "unknown"] as const) {
      const deps = onboardingDependencies({ mailDomain: async () => verdict });
      // Past the check: the sign-up's own rule refuses this one.
      const error = await deps
        .startSignUp(
          newMember(),
          { benchHandle: "lena.k", name: "Lena K.", email: "nowhere@" },
          null
        )
        .catch((thrown: unknown) => thrown);
      expect((error as OnboardingError).code).toBe("invalid_email");
      expect((error as OnboardingError).message).not.toBe(NO_MAIL_SERVER);
    }
  });
});

describe("the sign-up routes", () => {
  const ROOT = path.resolve(import.meta.dir, "../../..");
  /** Each route file, what it answers, and the handler it hands the request to. */
  const ROUTES: Array<[string, "GET" | "POST", string]> = [
    ["app/api/onboarding/route.ts", "GET", "handleOnboardingState"],
    ["app/api/onboarding/terms/route.ts", "POST", "handleAcceptTerms"],
    ["app/api/onboarding/profile/route.ts", "POST", "handleSignUpProfile"],
    ["app/api/onboarding/confirm/route.ts", "POST", "handleConfirmEmail"],
  ];
  /** A source without its comments: what it does, not what it says about itself. */
  const codeOf = (source: string) =>
    source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

  test("each hands the request to its handler with this server's dependencies, and answers nothing of its own", () => {
    for (const [file, method, handler] of ROUTES) {
      const source = codeOf(readFileSync(path.join(ROOT, file), "utf8"));
      const returns = [...source.matchAll(/\breturn\b[^;]*;/g)].map(
        ([statement]) => statement.replace(/\s+/g, " ")
      );
      expect({ file, returns }).toEqual({
        file,
        returns: [`return ${handler}(request, onboardingDependencies());`],
      });
      // One method, and no answer made in the route itself.
      expect({
        file,
        methods: [
          ...source.matchAll(/export (?:async )?function ([A-Z]+)\b/g),
        ].map(([, name]) => name),
      }).toEqual({ file, methods: [method] });
      expect({ file, own: /\bResponse\b/.test(source) }).toEqual({
        file,
        own: false,
      });
      // Answered on every request, never at build time.
      expect(source).toContain('export const dynamic = "force-dynamic";');
    }
  });

  test("a POST from another origin is refused before any session or database", async () => {
    const modules = await Promise.all([
      import("@/app/api/onboarding/terms/route"),
      import("@/app/api/onboarding/profile/route"),
      import("@/app/api/onboarding/confirm/route"),
    ]);
    for (const { POST, dynamic } of modules) {
      expect(dynamic).toBe("force-dynamic");
      for (const origin of ["https://evil.example", undefined]) {
        const response = await POST(
          new Request(`${TEST_APP_ORIGIN}/api/onboarding/x`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              ...(origin === undefined ? {} : { origin }),
            },
            body: JSON.stringify({ version: TERMS_VERSION }),
          })
        );
        expect(response.status).toBe(403);
        expect(response.headers.get("cache-control")).toBe("private, no-store");
        expect(await response.json()).toEqual({
          error: {
            code: "forbidden",
            message: "Send sign-up requests from Bench's own page",
          },
        });
      }
    }
    expect(errors).toEqual([]);
  });

  test("without a session to read, a route answers that it is unavailable, never where anyone stands", async () => {
    // Outside a request there are no cookies to read: the session's code
    // fails, and the routes answer 503 with a fixed line.
    const { GET, dynamic } = await import("@/app/api/onboarding/route");
    expect(dynamic).toBe("force-dynamic");
    const response = await GET(
      new Request(`${TEST_APP_ORIGIN}/api/onboarding`)
    );
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toEqual({
      error: {
        code: "unavailable",
        message: "Signing up isn't available right now. Please try again.",
      },
    });
    expect(errors).toEqual(["[onboarding] state failed"]);
  });
});
