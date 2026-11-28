import "./test-env";
import { beforeAll, describe, expect, spyOn, test } from "bun:test";
import type { SignInStep } from "@/app/lib/passkeys/wire";
import { PasskeyFlowError } from "./passkey-flows";
import {
  handleAddPasskey,
  handlePasskeyList,
  handlePasskeyOptions,
  handlePendingStep,
  handleRecoveryCode,
  handleRecoveryConfirm,
  handleRecoveryPasskey,
  handleRemovePasskey,
  handleSignInCreate,
  handleSignInPasskey,
  handleSignInX,
  handleStop,
  handleStopFromSettings,
  handleStopOptions,
  type PasskeyRouteDependencies,
} from "./passkey-handlers";
import { TEST_APP_ORIGIN } from "./test-env";
import { TurnkeyBusyError } from "./turnkey-throttle";
import { MemberBarredError } from "./x-sign-in";

const MEMBER = "6f0c6a4e-1f7e-4c55-9a39-7c2a0c3f1b11";
const KEY = `02${"ab".repeat(32)}`;
const b64 = "AAAA";
const ASSERTION = {
  credentialId: b64,
  authenticatorData: b64,
  clientDataJSON: b64,
  signature: b64,
};
const ATTESTATION = {
  credentialId: b64,
  clientDataJSON: b64,
  attestationObject: b64,
  transports: ["internal"],
};
const OPTIONS = {
  challenge: "A".repeat(43),
  rpId: "localhost",
  allowCredentials: [],
  timeoutMs: 1,
};
const STEP: SignInStep = {
  step: "passkey",
  handle: "lena",
  options: OPTIONS,
  replacement: null,
  recoveryEmail: null,
  expiresAt: new Date().toISOString(),
};
const LIST = {
  passkeys: [],
  replacement: null,
  canAdd: true,
  canRemove: false,
};

beforeAll(() => {
  spyOn(console, "error").mockImplementation(() => {});
});

/** Fakes for every dependency, counting what was done. */
function fakes(overrides: Partial<PasskeyRouteDependencies> = {}) {
  const calls: string[] = [];
  const record =
    <T>(name: string, value: T) =>
    async (...args: unknown[]) => {
      calls.push(`${name}${args.length ? ` ${JSON.stringify(args)}` : ""}`);
      return value;
    };
  const deps: PasskeyRouteDependencies = {
    sameOrigin: (request) => request.headers.get("origin") === TEST_APP_ORIGIN,
    configured: true,
    allow: () => true,
    clientOf: () => "203.0.113.7",
    stepToken: async () => "step-token",
    setStepToken: record("setStepToken", undefined),
    clearStepToken: record("clearStepToken", undefined),
    member: async () => ({ id: MEMBER }),
    currentSessionId: async () => "this-session",
    createSession: record("createSession", undefined),
    beginXSignIn: record("beginXSignIn", {
      userId: MEMBER,
      oidcToken: "token",
      xHandle: "lena",
      tokenExpiresAt: null,
    }),
    startStep: record("startStep", {
      token: "new-token",
      expiresAt: new Date(0),
      step: STEP,
    }),
    currentStep: record("currentStep", STEP),
    signIn: record("signIn", {
      userId: MEMBER,
      sessionJwt: "jwt",
      expiresAt: new Date(0).toISOString(),
      replacement: null,
    }),
    signInFirst: record("signInFirst", {
      userId: MEMBER,
      sessionJwt: "jwt",
      expiresAt: new Date(0).toISOString(),
      replacement: null,
    }),
    requestCode: record("requestCode", STEP),
    confirmCode: record("confirmCode", STEP),
    finishRecovery: record("finishRecovery", {
      step: "recovery_requested",
      activatesAt: new Date(0).toISOString(),
    }),
    stopOptions: record("stopOptions", { options: OPTIONS }),
    stopFromPage: record("stopFromPage", { stopped: null }),
    list: record("list", LIST),
    options: record("options", { purpose: "stop" as const, options: OPTIONS }),
    add: record("add", LIST),
    remove: record("remove", LIST),
    stop: record("stop", LIST),
    ...overrides,
  };
  return { deps, calls };
}

const post = (
  path: string,
  body: unknown,
  origin: string | null = TEST_APP_ORIGIN
) =>
  new Request(`${TEST_APP_ORIGIN}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(origin ? { origin } : {}),
    },
    body: JSON.stringify(body),
  });

const POSTS: Array<
  [
    string,
    (request: Request, deps: PasskeyRouteDependencies) => Promise<Response>,
    unknown,
  ]
> = [
  [
    "/api/auth/x",
    handleSignInX,
    { code: "c", codeVerifier: "v".repeat(43), publicKey: KEY },
  ],
  [
    "/api/auth/passkey",
    handleSignInPasskey,
    { assertion: ASSERTION, publicKey: KEY },
  ],
  [
    "/api/auth/passkey/create",
    handleSignInCreate,
    { attestation: ATTESTATION, publicKey: KEY },
  ],
  ["/api/auth/recovery/code", handleRecoveryCode, {}],
  ["/api/auth/recovery/confirm", handleRecoveryConfirm, { code: "12345678" }],
  [
    "/api/auth/recovery/passkey",
    handleRecoveryPasskey,
    { attestation: ATTESTATION },
  ],
  ["/api/passkey-stop/options", handleStopOptions, {}],
  ["/api/passkey-stop", handleStop, { assertion: ASSERTION }],
  ["/api/passkeys/options", handlePasskeyOptions, { purpose: "stop" }],
  [
    "/api/passkeys/add",
    handleAddPasskey,
    { attestation: ATTESTATION, approval: null },
  ],
  [
    "/api/passkeys/remove",
    handleRemovePasskey,
    { passkeyId: MEMBER, approval: ASSERTION },
  ],
  ["/api/passkeys/stop", handleStopFromSettings, { approval: ASSERTION }],
];

describe("every POST", () => {
  for (const [path, handler, body] of POSTS) {
    test(`${path}: refused from another origin, before anything is read or done`, async () => {
      const { deps, calls } = fakes();
      const response = await handler(
        post(path, body, "https://evil.example"),
        deps
      );
      expect(response.status).toBe(403);
      expect(calls).toEqual([]);
    });

    test(`${path}: a body that isn't the route's is a 400, and nothing is done`, async () => {
      const { deps, calls } = fakes();
      const response = await handler(
        post(path, {
          unexpected: true,
          ...(typeof body === "object" ? {} : {}),
        }),
        deps
      );
      expect(response.status).toBe(400);
      expect(calls).toEqual([]);
    });

    test(`${path}: the documented body goes through, and the answer is private`, async () => {
      const { deps } = fakes();
      const response = await handler(post(path, body), deps);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
    });

    test(`${path}: over the limit, nothing is done`, async () => {
      const { deps, calls } = fakes({ allow: () => false });
      const response = await handler(post(path, body), deps);
      expect(response.status).toBe(429);
      expect(calls).toEqual([]);
    });
  }
});

describe("sign-in", () => {
  test("X sets the step's cookie and answers the step; no session", async () => {
    const { deps, calls } = fakes();
    const response = await handleSignInX(
      post("/api/auth/x", POSTS[0][2]),
      deps
    );
    expect(await response.json()).toEqual(JSON.parse(JSON.stringify(STEP)));
    expect(calls.some((c) => c.startsWith("setStepToken"))).toBe(true);
    expect(calls.some((c) => c.startsWith("createSession"))).toBe(false);
  });

  test("a checked passkey opens the Bench session and ends the step; the member's id isn't answered", async () => {
    const { deps, calls } = fakes();
    const response = await handleSignInPasskey(
      post("/api/auth/passkey", POSTS[1][2]),
      deps
    );
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toEqual({
      sessionJwt: "jwt",
      expiresAt: new Date(0).toISOString(),
      replacement: null,
    });
    expect(calls.filter((c) => c.startsWith("createSession"))).toHaveLength(1);
    expect(calls.some((c) => c.startsWith("clearStepToken"))).toBe(true);
  });

  test("a refused passkey opens nothing and answers its code", async () => {
    const { deps, calls } = fakes({
      signIn: async () => {
        throw new PasskeyFlowError(
          "wrong_passkey",
          401,
          "That passkey isn't one of yours"
        );
      },
    });
    const response = await handleSignInPasskey(
      post("/api/auth/passkey", POSTS[1][2]),
      deps
    );
    expect(response.status).toBe(401);
    expect(
      ((await response.json()) as { error: { code: string } }).error.code
    ).toBe("wrong_passkey");
    expect(calls.some((c) => c.startsWith("createSession"))).toBe(false);
  });

  test("a lost-passkey request ends the step without a session", async () => {
    const { deps, calls } = fakes();
    await handleRecoveryPasskey(
      post("/api/auth/recovery/passkey", POSTS[5][2]),
      deps
    );
    expect(calls.some((c) => c.startsWith("clearStepToken"))).toBe(true);
    expect(calls.some((c) => c.startsWith("createSession"))).toBe(false);
  });

  test("an unexpected failure answers a fixed message, never its own words", async () => {
    const { deps } = fakes({
      beginXSignIn: async () => {
        throw new Error("secret detail");
      },
    });
    const response = await handleSignInX(
      post("/api/auth/x", POSTS[0][2]),
      deps
    );
    expect(response.status).toBe(400);
    expect(JSON.stringify(await response.json())).not.toContain("secret");
  });

  test("a barred member is told so, and nothing goes on", async () => {
    const { deps, calls } = fakes({
      beginXSignIn: async () => {
        throw new MemberBarredError();
      },
    });
    const response = await handleSignInX(
      post("/api/auth/x", POSTS[0][2]),
      deps
    );
    expect(response.status).toBe(403);
    expect((await response.json()).error).toEqual({
      code: "barred",
      message: "This account is barred from signing in. Please contact Bench.",
    });
    expect(calls.some((c) => c.startsWith("startStep"))).toBe(false);
    expect(calls.some((c) => c.startsWith("setStepToken"))).toBe(false);
  });

  test("Turnkey's requests taken for now: a 429 that says to wait, at X and at the passkey", async () => {
    for (const thrown of [
      new TurnkeyBusyError(),
      Object.assign(
        new Error(
          "Turnkey error 8: Resource exhausted; please wait a minute and try again."
        ),
        { code: 8 }
      ),
    ]) {
      const { deps } = fakes({
        beginXSignIn: async () => {
          throw thrown;
        },
        signIn: async () => {
          throw thrown;
        },
      });
      for (const response of [
        await handleSignInX(post("/api/auth/x", POSTS[0][2]), deps),
        await handleSignInPasskey(
          post("/api/auth/passkey", { assertion: ASSERTION, publicKey: KEY }),
          deps
        ),
      ]) {
        expect(response.status).toBe(429);
        expect((await response.json()).error.code).toBe("rate_limited");
      }
    }
  });

  test("the step again, from its cookie", async () => {
    const { deps } = fakes();
    const response = await handlePendingStep(
      new Request(`${TEST_APP_ORIGIN}/api/auth/pending`),
      deps
    );
    expect(response.status).toBe(200);
  });
});

describe("the stop page", () => {
  test("has no count of everyone's: each route counts the browser alone, so a flood from others leaves a member's stop open", async () => {
    const asked: string[] = [];
    const { deps } = fakes({
      allow: (key, route) => {
        asked.push(`${route} ${key}`);
        // Everyone's count is full, as a flood would leave it.
        return key !== "all";
      },
    });
    const options = await handleStopOptions(
      post("/api/passkey-stop/options", {}),
      deps
    );
    const stop = await handleStop(
      post("/api/passkey-stop", { assertion: ASSERTION }),
      deps
    );
    expect([options.status, stop.status]).toEqual([200, 200]);
    expect(asked).toEqual(["stopPage 203.0.113.7", "stopPage 203.0.113.7"]);
  });

  test("a stop hands the flow its limit per passkey, which counts on the stop route's own", async () => {
    const asked: string[] = [];
    let limit: ((credentialId: string) => boolean) | null = null;
    const { deps } = fakes({
      allow: (key, route) => {
        asked.push(`${route} ${key}`);
        return true;
      },
      stopFromPage: async (_input, allowVerified) => {
        limit = allowVerified;
        return { stopped: null };
      },
    });
    await handleStop(post("/api/passkey-stop", { assertion: ASSERTION }), deps);
    expect(limit).not.toBeNull();
    // The flow asks it only once an answer verified (passkey-flows.ts).
    expect(asked).toEqual(["stopPage 203.0.113.7"]);
    limit!("credential-1");
    expect(asked).toEqual([
      "stopPage 203.0.113.7",
      "stopCredential credential-1",
    ]);
  });
});

describe("X sign-in's count of everyone's", () => {
  test("counts only a request whose body is one, after the browser's own", async () => {
    const asked: string[] = [];
    const { deps } = fakes({
      allow: (key, route) => {
        asked.push(`${route} ${key}`);
        return true;
      },
    });
    const junk = await handleSignInX(post("/api/auth/x", { junk: true }), deps);
    expect(junk.status).toBe(400);
    expect(asked).toEqual(["signInX 203.0.113.7"]);
    const good = await handleSignInX(post("/api/auth/x", POSTS[0][2]), deps);
    expect(good.status).toBe(200);
    expect(asked).toEqual([
      "signInX 203.0.113.7",
      "signInX 203.0.113.7",
      "signInX all",
    ]);
  });

  test("full, it refuses before X is asked", async () => {
    const { deps, calls } = fakes({ allow: (key) => key !== "all" });
    const response = await handleSignInX(
      post("/api/auth/x", POSTS[0][2]),
      deps
    );
    expect(response.status).toBe(429);
    expect(calls).toEqual([]);
  });

  test("the new step replaces the one this browser's cookie named", async () => {
    const { deps, calls } = fakes();
    await handleSignInX(post("/api/auth/x", POSTS[0][2]), deps);
    const started = calls.find((c) => c.startsWith("startStep"));
    expect(started).toEndWith(`"${KEY}","step-token"]`);
  });
});

describe("Settings", () => {
  test("signed out, nothing is read or done", async () => {
    const { deps, calls } = fakes({ member: async () => null });
    expect((await handlePasskeyList(deps)).status).toBe(401);
    expect(
      (await handleAddPasskey(post("/api/passkeys/add", POSTS[9][2]), deps))
        .status
    ).toBe(401);
    expect(calls).toEqual([]);
  });

  test("a removal keeps the session it came with: the member's others end", async () => {
    const { deps, calls } = fakes();
    await handleRemovePasskey(post("/api/passkeys/remove", POSTS[10][2]), deps);
    const removal = calls.find((c) => c.startsWith("remove"));
    expect(removal).toContain('"keepSessionId":"this-session"');
    expect(removal).toContain(MEMBER);
  });
});
