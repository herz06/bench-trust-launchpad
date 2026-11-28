import "./test-env";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  BENCH_HANDLE_RULE,
  DISPLAY_NAME_RULE,
  EMAIL_RULE,
} from "../onboarding/rules";
import { TERMS_VERSION } from "../onboarding/terms";
import type {
  OnboardingErrorCode,
  OnboardingErrorPayload,
  OnboardingState,
} from "../onboarding/types";
import {
  acceptTerms,
  confirmSignUp,
  OnboardingError,
  startSignUp,
} from "./onboarding";
import {
  handleAcceptTerms,
  handleConfirmEmail,
  handleOnboardingState,
  handleSignUpProfile,
  type OnboardingAction,
  type OnboardingHandlerDependencies,
} from "./onboarding-handlers";

const ORIGIN = "http://localhost:3002";
const ME = "11111111-1111-4111-8111-111111111111";
const STATE: OnboardingState = {
  terms: { version: TERMS_VERSION, accepted: true },
  onboarded: false,
  profile: {
    benchHandle: "lena.k",
    name: "Lena K.",
    xHandle: "lena_on_x",
    xName: "Lena on X",
  },
  pendingEmail: "lena@example.com",
  codeExpiresAt: 1_794_400_600,
  resendAt: 1_794_400_060,
};
/** What a member typed, in a form the rules take. */
const PROFILE = {
  benchHandle: "lena.k",
  name: "Lena K.",
  email: "lena@example.com",
};
/** Stands for what must never reach a log or an answer. */
const SECRET = "lena@example.com typed 482913 as lena.k";

let asked: string[];
let errors: string[];
let spy: ReturnType<typeof spyOn>;
beforeEach(() => {
  asked = [];
  errors = [];
  spy = spyOn(console, "error").mockImplementation((...line: unknown[]) => {
    errors.push(line.join(" "));
  });
});
afterEach(() => spy.mockRestore());

function deps(
  overrides: Partial<OnboardingHandlerDependencies> = {}
): OnboardingHandlerDependencies {
  return {
    sameOrigin: (request) => request.headers.get("origin") === ORIGIN,
    memberId: async () => ME,
    allow: (memberId, what) => {
      asked.push(`allow ${what} ${memberId}`);
      return true;
    },
    state: async (memberId) => {
      asked.push(`state ${memberId}`);
      return STATE;
    },
    acceptTerms: async (memberId, version) => {
      asked.push(`acceptTerms ${memberId} ${version}`);
    },
    startSignUp: async (memberId, input) => {
      asked.push(`startSignUp ${memberId} ${JSON.stringify(input)}`);
    },
    confirmSignUp: async (memberId, code) => {
      asked.push(`confirmSignUp ${memberId} ${code}`);
    },
    ...overrides,
  };
}

/** A page's own GET: a browser sends no origin with it. */
const get = (path: string) => new Request(`${ORIGIN}${path}`);
const post = (path: string, body: unknown, origin: string | null = ORIGIN) =>
  new Request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(origin === null ? {} : { origin }),
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
/** A refusal's status and code; its answer is private and holds nothing but the error. */
const refused = async (response: Response) => {
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  const body = (await response.json()) as OnboardingErrorPayload;
  expect(Object.keys(body)).toEqual(["error"]);
  return [response.status, body.error.code];
};
/** The body of an answer that says where the member stands. */
const stands = async (response: Response) => {
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  return response.json();
};

const state = (d: OnboardingHandlerDependencies) =>
  handleOnboardingState(get("/api/onboarding"), d);
const terms = (
  d: OnboardingHandlerDependencies,
  body: unknown = { version: TERMS_VERSION },
  origin: string | null = ORIGIN
) => handleAcceptTerms(post("/api/onboarding/terms", body, origin), d);
const profile = (
  d: OnboardingHandlerDependencies,
  body: unknown = PROFILE,
  origin: string | null = ORIGIN
) => handleSignUpProfile(post("/api/onboarding/profile", body, origin), d);
const confirm = (
  d: OnboardingHandlerDependencies,
  body: unknown = { code: "482913" },
  origin: string | null = ORIGIN
) => handleConfirmEmail(post("/api/onboarding/confirm", body, origin), d);

type Route = (
  d: OnboardingHandlerDependencies,
  origin?: string | null
) => Promise<Response>;
/** The routes that do something: the three POSTs. */
type Step = Exclude<OnboardingAction, "state">;
/** Each route, asked for something it would answer, from Bench's page or from `origin`. */
const POSTS: Array<[Step, Route]> = [
  ["terms", (d, origin) => terms(d, undefined, origin)],
  ["profile", (d, origin) => profile(d, undefined, origin)],
  ["confirm", (d, origin) => confirm(d, undefined, origin)],
];
const ROUTES: Array<[OnboardingAction, Route]> = [
  ["state", (d) => state(d)],
  ...POSTS,
];

/** What each POST does when it goes through, as the fakes note it. */
const DONE: Record<Step, string> = {
  terms: `acceptTerms ${ME} ${TERMS_VERSION}`,
  profile: `startSignUp ${ME} ${JSON.stringify(PROFILE)}`,
  confirm: `confirmSignUp ${ME} 482913`,
};

describe("who may ask the sign-up routes", () => {
  test("every route answers the signed-in member, whoever they are: no invitation is asked for", async () => {
    for (const [name, route] of ROUTES) {
      asked = [];
      expect(await stands(await route(deps()))).toEqual(STATE);
      // The limit asked is the route's own, for the session's member; then
      // what the route does; then where the member stands after it.
      expect(asked).toEqual([
        `allow ${name} ${ME}`,
        ...(name === "state" ? [] : [DONE[name]]),
        `state ${ME}`,
      ]);
    }
    expect(errors).toEqual([]);
  });

  test("a POST from anywhere but Bench's own page is refused before the session is read", async () => {
    const untouched = {
      memberId: async () => {
        throw new Error("the session was read");
      },
    };
    for (const [, route] of POSTS) {
      for (const origin of ["https://evil.example", "null", null])
        expect(await refused(await route(deps(untouched), origin))).toEqual([
          403,
          "forbidden",
        ]);
      // Whatever the request says of itself: the dependency decides.
      expect(
        await refused(
          await route(deps({ ...untouched, sameOrigin: () => false }))
        )
      ).toEqual([403, "forbidden"]);
    }
    expect(asked).toEqual([]);
    expect(errors).toEqual([]);
  });

  test("the GET is not held to an origin: a browser sends none with its own page's GET", async () => {
    const response = await state(
      deps({
        sameOrigin: () => {
          throw new Error("the origin was asked for");
        },
      })
    );
    expect(await stands(response)).toEqual(STATE);
    expect(errors).toEqual([]);
  });

  test("nobody signed in, then a member over their limit: refused in that order, before anything is read or done", async () => {
    for (const [name, route] of ROUTES) {
      asked = [];
      expect(
        await refused(
          await route(deps({ memberId: async () => null, allow: () => false }))
        )
      ).toEqual([401, "signed_out"]);
      expect(
        await refused(await route(deps({ memberId: async () => "" })))
      ).toEqual([401, "signed_out"]);
      expect(asked).toEqual([]);

      const limited = deps({
        allow: (memberId, what) => {
          asked.push(`allow ${what} ${memberId}`);
          return false;
        },
      });
      expect(await refused(await route(limited))).toEqual([
        429,
        "rate_limited",
      ]);
      // Nothing was read, accepted, saved, mailed or confirmed.
      expect(asked).toEqual([`allow ${name} ${ME}`]);
    }
    // The limit comes before the body is looked at: asking is what counts.
    for (const route of [terms, profile, confirm])
      expect(
        await refused(await route(deps({ allow: () => false }), "not json"))
      ).toEqual([429, "rate_limited"]);
    expect(errors).toEqual([]);
  });

  test("anything unexpected answers 503 with one fixed line and no detail", async () => {
    const failing = () => {
      throw new Error(`select failed: ${SECRET}`);
    };
    const broken: Array<
      [Partial<OnboardingHandlerDependencies>, OnboardingAction[]]
    > = [
      [{ memberId: failing }, ["state", "terms", "profile", "confirm"]],
      [{ allow: failing }, ["state", "terms", "profile", "confirm"]],
      [{ state: failing }, ["state", "terms", "profile", "confirm"]],
      // The GET asks for no origin and does nothing but read.
      [{ sameOrigin: failing }, ["terms", "profile", "confirm"]],
      [{ acceptTerms: failing }, ["terms"]],
      [{ startSignUp: failing }, ["profile"]],
      [{ confirmSignUp: failing }, ["confirm"]],
    ];
    for (const [overrides, routes] of broken) {
      for (const [name, route] of ROUTES) {
        if (!routes.includes(name)) continue;
        errors = [];
        const response = await route(deps(overrides));
        expect(response.status).toBe(503);
        expect(response.headers.get("cache-control")).toBe("private, no-store");
        expect(await response.json()).toEqual({
          error: {
            code: "unavailable",
            message: "Signing up isn't available right now. Please try again.",
          },
        });
        expect(errors).toEqual([`[onboarding] ${name} failed`]);
      }
    }
  });
});

describe("bodies (the second review's H-14)", () => {
  test("every POST refuses a body over 16 KiB with 413, after the member and their limit, and does nothing", async () => {
    const padding = "x".repeat(17_000);
    for (const [step, route] of [
      ["terms", (d) => terms(d, { version: TERMS_VERSION, padding })],
      ["profile", (d) => profile(d, { ...PROFILE, padding })],
      ["confirm", (d) => confirm(d, { code: "482913", padding })],
    ] as Array<[Step, Route]>) {
      asked = [];
      const answer: unknown[] = await refused(await route(deps()));
      expect([step, ...answer]).toEqual([step, 413, "too_large"]);
      expect(asked).toEqual([`allow ${step} ${ME}`]);
    }
  });
});

describe("GET /api/onboarding", () => {
  test("where the member stands: its own fields, and nothing else a dependency hands over", async () => {
    const response = await state(
      deps({
        state: async () =>
          ({
            ...STATE,
            terms: { ...STATE.terms, acceptedAt: "2026-11-11" },
            profile: { ...STATE.profile, email: "confirmed@example.com" },
            id: ME,
            emailCodeHash: "8d969eef6ecad3c2",
            walletCiphertext: "v1.sealed",
          }) as OnboardingState,
      })
    );
    const text = await response.clone().text();
    expect(await stands(response)).toEqual(STATE);
    for (const extra of [
      "acceptedAt",
      "confirmed@example.com",
      ME,
      "8d969eef6ecad3c2",
      "v1.sealed",
    ])
      expect(text).not.toContain(extra);
  });

  test("a member without anything yet: nulls stay nulls", async () => {
    const fresh: OnboardingState = {
      terms: { version: TERMS_VERSION, accepted: false },
      onboarded: false,
      profile: { benchHandle: null, name: null, xHandle: "lena", xName: null },
      pendingEmail: null,
      codeExpiresAt: null,
      resendAt: null,
    };
    expect(
      await stands(await state(deps({ state: async () => fresh })))
    ).toEqual(fresh);
    const finished: OnboardingState = { ...STATE, onboarded: true };
    expect(
      await stands(await state(deps({ state: async () => finished })))
    ).toEqual(finished);
  });

  test("a session for a member the database doesn't have is nobody's", async () => {
    expect(
      await refused(await state(deps({ state: async () => null })))
    ).toEqual([401, "signed_out"]);
    expect(errors).toEqual([]);
  });
});

describe("POST /api/onboarding/terms", () => {
  test("accepts the current version for the session's member, and answers where they stand now", async () => {
    expect(await stands(await terms(deps()))).toEqual(STATE);
    expect(asked).toEqual([
      `allow terms ${ME}`,
      `acceptTerms ${ME} ${TERMS_VERSION}`,
      `state ${ME}`,
    ]);
  });

  test("a version that isn't the current one: the terms have changed, and nothing is accepted", async () => {
    for (const version of [
      "draft-2026-01-01",
      `${TERMS_VERSION} `,
      TERMS_VERSION.toUpperCase(),
      "x".repeat(64),
    ]) {
      const response = await terms(deps(), { version });
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({
        error: {
          code: "terms_changed",
          message:
            "Bench's terms have changed. Read them again before you accept.",
        },
      });
    }
    expect(asked.filter((line) => !line.startsWith("allow"))).toEqual([]);
    expect(errors).toEqual([]);
  });

  test("a body that isn't a version and nothing else is refused", async () => {
    for (const body of [
      "not json",
      "",
      {},
      null,
      [TERMS_VERSION],
      TERMS_VERSION,
      { version: "" },
      { version: 5 },
      { version: null },
      { version: [TERMS_VERSION] },
      { version: "x".repeat(65) },
      { version: TERMS_VERSION, memberId: ME },
      { version: TERMS_VERSION, accepted: true },
    ])
      expect(await refused(await terms(deps(), body))).toEqual([
        400,
        "bad_request",
      ]);
    expect(asked.filter((line) => !line.startsWith("allow"))).toEqual([]);
  });
});

describe("POST /api/onboarding/profile", () => {
  test("passes on what was typed as the rules keep it, for the session's member, and answers where they stand now", async () => {
    const response = await profile(deps(), {
      benchHandle: "  @Lena.K ",
      name: "  Lena K.\n",
      email: " Lena@Example.com ",
    });
    expect(await stands(response)).toEqual(STATE);
    expect(asked).toEqual([
      `allow profile ${ME}`,
      `startSignUp ${ME} {"benchHandle":"lena.k","name":"Lena K.","email":"Lena@Example.com"}`,
      `state ${ME}`,
    ]);
  });

  test("a field that isn't one is refused by its own code and rule, the first of them, and nothing is asked", async () => {
    const cases: Array<[Partial<typeof PROFILE>, OnboardingErrorCode, string]> =
      [
        [{ benchHandle: "ab" }, "invalid_handle", BENCH_HANDLE_RULE],
        [{ benchHandle: "has space" }, "invalid_handle", BENCH_HANDLE_RULE],
        [{ benchHandle: "" }, "invalid_handle", BENCH_HANDLE_RULE],
        // However long: a field that is too long is that field's refusal.
        [
          { benchHandle: "x".repeat(10_000) },
          "invalid_handle",
          BENCH_HANDLE_RULE,
        ],
        [{ name: "L" }, "invalid_name", DISPLAY_NAME_RULE],
        [{ name: "Lena\tK" }, "invalid_name", DISPLAY_NAME_RULE],
        [{ name: "x".repeat(10_000) }, "invalid_name", DISPLAY_NAME_RULE],
        [{ email: "lena" }, "invalid_email", EMAIL_RULE],
        [{ email: "lena@example" }, "invalid_email", EMAIL_RULE],
        [
          { email: `${"x".repeat(10_000)}@example.com` },
          "invalid_email",
          EMAIL_RULE,
        ],
        [
          { benchHandle: "!", name: "", email: "" },
          "invalid_handle",
          BENCH_HANDLE_RULE,
        ],
        [{ name: "", email: "" }, "invalid_name", DISPLAY_NAME_RULE],
      ];
    for (const [wrong, code, message] of cases) {
      const response = await profile(deps(), { ...PROFILE, ...wrong });
      expect(response.status).toBe(400);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(await response.json()).toEqual({ error: { code, message } });
    }
    expect(asked.filter((line) => !line.startsWith("allow"))).toEqual([]);
    expect(errors).toEqual([]);
  });

  test("a body that isn't the three fields and nothing else is refused", async () => {
    for (const body of [
      "not json",
      {},
      null,
      [PROFILE],
      { benchHandle: "lena.k", name: "Lena K." },
      { benchHandle: "lena.k", email: "lena@example.com" },
      { name: "Lena K.", email: "lena@example.com" },
      { ...PROFILE, benchHandle: 5 },
      { ...PROFILE, name: null },
      { ...PROFILE, email: ["lena@example.com"] },
      // Who signs up is the session's member: a body can't name another.
      { ...PROFILE, memberId: "22222222-2222-4222-8222-222222222222" },
      { ...PROFILE, id: "22222222-2222-4222-8222-222222222222" },
      { ...PROFILE, code: "482913" },
      { ...PROFILE, onboarded: true },
    ])
      expect(await refused(await profile(deps(), body))).toEqual([
        400,
        "bad_request",
      ]);
    expect(asked.filter((line) => !line.startsWith("allow"))).toEqual([]);
  });
});

describe("POST /api/onboarding/confirm", () => {
  test("passes on the code's six digits for the session's member, and answers where they stand now", async () => {
    const finished = { ...STATE, onboarded: true, pendingEmail: null };
    const response = await confirm(
      deps({
        state: async (memberId) => {
          asked.push(`state ${memberId}`);
          return finished;
        },
      }),
      { code: " 482 913\n" }
    );
    expect(await stands(response)).toEqual(finished);
    expect(asked).toEqual([
      `allow confirm ${ME}`,
      `confirmSignUp ${ME} 482913`,
      `state ${ME}`,
    ]);
  });

  test("text that can't be a code is a bad request, and is never counted as a guess", async () => {
    for (const body of [
      "not json",
      {},
      null,
      "482913",
      { code: "" },
      { code: "48291" },
      { code: "4829133" },
      { code: "48291a" },
      { code: "four82913" },
      { code: 482913 },
      { code: ["482913"] },
      { code: null },
      { code: `${" ".repeat(60)}482913` },
      { code: "482913", memberId: ME },
      { code: "482913", email: "lena@example.com" },
    ]) {
      const response = await confirm(deps(), body);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        error: {
          code: "bad_request",
          message: "Enter the six-digit code from the mail",
        },
      });
    }
    // The count of wrong guesses lives behind confirmSignUp: never asked.
    expect(asked.filter((line) => !line.startsWith("allow"))).toEqual([]);
    expect(errors).toEqual([]);
  });
});

describe("a refusal of signing up itself", () => {
  /** Each refusal a dependency can come back with, and the route it comes from. */
  const REFUSALS: Array<[Step, OnboardingError]> = [
    ["terms", new OnboardingError("terms_changed", 409, "The terms changed.")],
    ["terms", new OnboardingError("signed_out", 401, "Sign in first")],
    [
      "profile",
      new OnboardingError("terms_not_accepted", 403, "Accept the terms."),
    ],
    ["profile", new OnboardingError("already_set_up", 409, "Already done.")],
    ["profile", new OnboardingError("invalid_handle", 400, "Not a handle.")],
    ["profile", new OnboardingError("invalid_name", 400, "Not a name.")],
    ["profile", new OnboardingError("invalid_email", 400, "Not an address.")],
    [
      "profile",
      new OnboardingError(
        "handle_taken",
        409,
        "That handle is taken. Choose another."
      ),
    ],
    [
      "profile",
      new OnboardingError("code_just_sent", 429, "Wait 42 seconds.", 42),
    ],
    [
      "profile",
      new OnboardingError("mail_unavailable", 503, "The mail didn't go out."),
    ],
    ["confirm", new OnboardingError("bad_request", 400, "Not a code.")],
    ["confirm", new OnboardingError("already_set_up", 409, "Already done.")],
    ["confirm", new OnboardingError("no_code", 409, "No code.")],
    ["confirm", new OnboardingError("code_expired", 410, "Expired.")],
    [
      "confirm",
      new OnboardingError("too_many_attempts", 429, "Too many tries."),
    ],
    [
      "confirm",
      new OnboardingError(
        "wrong_code",
        400,
        "That code isn't right. Check the mail and try again."
      ),
    ],
    [
      "confirm",
      new OnboardingError(
        "email_taken",
        409,
        "That email address is already used on Bench. Use another one."
      ),
    ],
  ];

  test("is answered with its own status, code and sentence, and noted as one fixed line", async () => {
    for (const [name, error] of REFUSALS) {
      asked = [];
      errors = [];
      const refusing = async () => {
        throw error;
      };
      const route = POSTS.find(([what]) => what === name)![1];
      const response = await route(
        deps({
          acceptTerms: refusing,
          startSignUp: refusing,
          confirmSignUp: refusing,
        })
      );
      expect(response.status).toBe(error.status);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(await response.json()).toEqual({
        error:
          error.code === "code_just_sent"
            ? {
                code: error.code,
                message: error.message,
                retryAfterSeconds: 42,
              }
            : { code: error.code, message: error.message },
      });
      expect(errors).toEqual([`[onboarding] ${name} refused: ${error.code}`]);
      // Where the member stands isn't read for an answer that is a refusal.
      expect(asked).toEqual([`allow ${name} ${ME}`]);
    }
  });

  test("names the seconds to wait only where a refusal has them, zero included", async () => {
    const waiting = async (seconds: number | undefined) => {
      const response = await profile(
        deps({
          startSignUp: async () => {
            throw new OnboardingError("code_just_sent", 429, "Wait.", seconds);
          },
        })
      );
      return ((await response.json()) as OnboardingErrorPayload).error;
    };
    expect(await waiting(1)).toEqual({
      code: "code_just_sent",
      message: "Wait.",
      retryAfterSeconds: 1,
    });
    expect(await waiting(0)).toEqual({
      code: "code_just_sent",
      message: "Wait.",
      retryAfterSeconds: 0,
    });
    expect(await waiting(undefined)).toEqual({
      code: "code_just_sent",
      message: "Wait.",
    });
  });

  test("when reading where the member stands is what refuses, that is the answer too", async () => {
    const response = await state(
      deps({
        state: async () => {
          throw new OnboardingError("signed_out", 401, "Sign in first");
        },
      })
    );
    expect(await refused(response)).toEqual([401, "signed_out"]);
    expect(errors).toEqual(["[onboarding] state refused: signed_out"]);
  });

  test("the log never holds what a member typed or what an error said", async () => {
    await profile(
      deps({
        startSignUp: async () => {
          throw new OnboardingError("handle_taken", 409, SECRET);
        },
      })
    );
    await confirm(
      deps({
        confirmSignUp: async () => {
          throw new Error(SECRET);
        },
      })
    );
    await profile(deps(), { ...PROFILE, email: "not an address" });
    await confirm(deps(), { code: "wrong!" });
    expect(errors).toEqual([
      "[onboarding] profile refused: handle_taken",
      "[onboarding] confirm failed",
    ]);
  });
});

describe("after a POST went through", () => {
  test("a member the database no longer has is nobody; a state that can't be read is a 503", async () => {
    for (const [name, route] of POSTS) {
      asked = [];
      errors = [];
      expect(
        await refused(
          await route(
            deps({
              state: async (memberId) => {
                asked.push(`state ${memberId}`);
                return null;
              },
            })
          )
        )
      ).toEqual([401, "signed_out"]);
      // The step itself was taken.
      expect(asked).toEqual([`allow ${name} ${ME}`, DONE[name], `state ${ME}`]);
      expect(errors).toEqual([]);

      expect(
        await refused(
          await route(
            deps({
              state: async () => {
                throw new Error(SECRET);
              },
            })
          )
        )
      ).toEqual([503, "unavailable"]);
      expect(errors).toEqual([`[onboarding] ${name} failed`]);
    }
  });
});

describe("the routes and the database's side say the same of the same refusal", () => {
  /** What a call was refused with, by the database's side, before it asks the database anything. */
  const refusalOf = async (call: Promise<unknown>) => {
    const error = await call.then(
      () => null,
      (thrown: unknown) => thrown
    );
    expect(error).toBeInstanceOf(OnboardingError);
    const { status, code, message } = error as OnboardingError;
    return { status, error: { code, message } };
  };
  const answerOf = async (response: Response) => ({
    status: response.status,
    error: ((await response.json()) as OnboardingErrorPayload).error,
  });
  const clock = { now: () => new Date("2026-11-11T12:00:00Z") };
  const signUp = (input: typeof PROFILE) =>
    startSignUp(ME, input, {
      ...clock,
      newCode: () => "482913",
      send: async () => true,
      approve: async () => {},
    });

  test("a version that isn't the current one", async () => {
    expect(await answerOf(await terms(deps(), { version: "another" }))).toEqual(
      await refusalOf(acceptTerms(ME, "another"))
    );
  });

  test("a field that isn't one", async () => {
    for (const wrong of [
      { benchHandle: "no" },
      { name: "?" },
      { email: "nowhere" },
    ]) {
      const input = { ...PROFILE, ...wrong };
      expect(await answerOf(await profile(deps(), input))).toEqual(
        await refusalOf(signUp(input))
      );
    }
  });

  test("text that can't be a code", async () => {
    expect(await answerOf(await confirm(deps(), { code: "48291" }))).toEqual(
      await refusalOf(confirmSignUp(ME, "48291", clock))
    );
  });

  test("nobody signed in", async () => {
    expect(
      await answerOf(await terms(deps({ memberId: async () => null })))
    ).toEqual(await refusalOf(acceptTerms("not-a-member", TERMS_VERSION)));
  });
});
