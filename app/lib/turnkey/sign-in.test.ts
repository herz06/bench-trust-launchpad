/**
 * The sign-in's steps in the browser (client.ts), with Turnkey's client,
 * the passkey prompts, the tab's storage and Bench's server standing in:
 * what goes to Bench at each step, what the tab keeps across a reload, and
 * the one rule that is easy to break: while a step is open, nothing clears
 * unused key pairs, because the step's session key is one of them until
 * its session is stored.
 *   bun test --conditions=react-server app/lib/turnkey/sign-in.test.ts
 */
import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import * as realBrowser from "../passkeys/browser";
import { SIGN_IN_MEMO_KEY, type SignInError } from "../passkeys/sign-in-steps";
import type {
  AssertionJSON,
  AttestationJSON,
  CreationOptionsJSON,
  SignInStep,
} from "../passkeys/wire";
import { newPendingLogin, PENDING_LOGIN_KEY } from "./pending-login";

const realCore = await import("@turnkey/core");

// ---------------------------------------------------------------- the stand-ins

/** What Turnkey's client was asked, in order. */
const turnkey: string[] = [];
let storedSession: { sessionToken: string; sessionKey: string } | null = null;

class FakeTurnkeyClient {
  async init() {
    turnkey.push("init");
  }
  async clearSession() {
    turnkey.push("clearSession");
  }
  async clearUnusedKeyPairs() {
    turnkey.push("clearUnusedKeyPairs");
  }
  async storeSession(params: { sessionToken: string; sessionKey: string }) {
    turnkey.push("storeSession");
    storedSession = params;
  }
  async setActiveSession() {
    turnkey.push("setActiveSession");
  }
  async getSession() {
    return undefined;
  }
}

const ASSERTION: AssertionJSON = {
  credentialId: "Y3JlZGVudGlhbC0x",
  authenticatorData: "YXV0aERhdGE",
  clientDataJSON: "Y2xpZW50RGF0YQ",
  signature: "c2lnbmF0dXJl",
};
const ATTESTATION: AttestationJSON = {
  credentialId: "Y3JlZGVudGlhbC0y",
  clientDataJSON: "Y2xpZW50RGF0YQ",
  attestationObject: "YXR0ZXN0YXRpb24",
  transports: ["internal"],
};
/** What the passkey prompts were asked for. */
const prompts: string[] = [];

mock.module("@turnkey/core", () => ({
  ...realCore,
  TurnkeyClient: FakeTurnkeyClient,
}));
mock.module("../passkeys/browser", () => ({
  ...realBrowser,
  passkeysAvailable: () => true,
  approveWithOptions: async () => {
    prompts.push("approve");
    return { assertion: ASSERTION, credentialId: new Uint8Array(16) };
  },
  createPasskeyFromOptions: async () => {
    prompts.push("create");
    return {
      attestation: ATTESTATION,
      credentialId: new Uint8Array(16),
      publicKey: new Uint8Array(33),
    };
  },
}));

function fakeStorage() {
  const items = new Map<string, string>();
  return {
    items,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
  };
}
const local = fakeStorage();
const session = fakeStorage();
const hadWindow = "window" in globalThis;
const realWindow = (globalThis as { window?: unknown }).window;
(globalThis as { window?: unknown }).window = {
  localStorage: local,
  get sessionStorage() {
    if (sessionBlocked) throw new DOMException("blocked", "SecurityError");
    return session;
  },
};
let sessionBlocked = false;

type Call = { method: string; path: string; body: unknown };
const calls: Call[] = [];
/** Bench's answers by path; a function may throw for "no answer". */
let answers: Record<string, () => Response> = {};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: string, init?: RequestInit) => {
  const path = String(input);
  if (path === "/api/auth/config")
    return json({
      turnkeyApiUrl: "https://api.turnkey.example",
      organizationId: "org",
      xClientId: "x-client",
      xAuthorizeUrl: "https://x.example/i/oauth2/authorize",
      redirectUri: "http://localhost:3002/auth/turnkey/callback",
    });
  calls.push({
    method: init?.method ?? "GET",
    path,
    body: init?.body ? JSON.parse(String(init.body)) : undefined,
  });
  const answer = answers[path];
  if (!answer) throw new TypeError("Failed to fetch");
  return answer();
}) as typeof fetch;

const client = await import("./client");

afterAll(() => {
  mock.module("@turnkey/core", () => realCore);
  mock.module("../passkeys/browser", () => realBrowser);
  globalThis.fetch = realFetch;
  if (hadWindow) (globalThis as { window?: unknown }).window = realWindow;
  else delete (globalThis as { window?: unknown }).window;
});

// ---------------------------------------------------------------- Bench's steps, made up

const KEY = `03${"5a".repeat(32)}`;
const CHALLENGE = "c".repeat(43);
const PASSKEY_STEP: SignInStep = {
  step: "passkey",
  handle: "lena",
  options: {
    challenge: CHALLENGE,
    rpId: "localhost",
    allowCredentials: [{ id: ASSERTION.credentialId }],
    timeoutMs: 120_000,
  },
  replacement: null,
  recoveryEmail: "l•••@example.com",
  expiresAt: "2026-12-02T14:15:00.000Z",
};
const CREATION: CreationOptionsJSON = {
  challenge: CHALLENGE,
  rpId: "localhost",
  rpName: "Bench",
  user: { id: "dXNlci1pZA", name: "lena", displayName: "Lena" },
  excludeCredentials: [],
  timeoutMs: 120_000,
};
const CODE_STEP: SignInStep = {
  step: "recovery_code",
  handle: "lena",
  sentTo: "l•••@example.com",
  resendAt: "2026-12-02T14:06:00.000Z",
  expiresAt: "2026-12-02T14:15:00.000Z",
};
const NEW_PASSKEY_STEP: SignInStep = {
  step: "recovery_passkey",
  handle: "lena",
  options: CREATION,
  expiresAt: "2026-12-02T14:15:00.000Z",
};
const SIGNED_IN = {
  sessionJwt: "eyJ.session.jwt",
  expiresAt: "2026-12-31T00:00:00.000Z",
  replacement: null,
  replaced: false,
};
const REPLACEMENT = {
  requestedAt: "2026-12-02T14:05:00.000Z",
  activatesAt: "2026-12-09T14:05:00.000Z",
};

/** The browser back from X: the pending login startXSignIn wrote, and X's answer in the address. */
function backFromX(returnTo = "/token/31") {
  const pending = newPendingLogin(KEY, returnTo);
  local.setItem(PENDING_LOGIN_KEY, JSON.stringify(pending));
  return `?code=x-code&state=${pending.state}`;
}

const kept = () => {
  const raw = session.getItem(SIGN_IN_MEMO_KEY);
  return raw ? JSON.parse(raw) : null;
};
const failure = (work: Promise<unknown>) =>
  work.then(
    () => {
      throw new Error("expected a failure");
    },
    (caught: unknown) => caught as SignInError
  );
const cleared = () => turnkey.filter((call) => call === "clearUnusedKeyPairs");

beforeEach(() => {
  client.forgetSignIn();
  local.items.clear();
  session.items.clear();
  sessionBlocked = false;
  calls.length = 0;
  turnkey.length = 0;
  prompts.length = 0;
  storedSession = null;
  answers = {};
});

// ---------------------------------------------------------------- the tests

describe("after X", () => {
  test("Bench gets X's code as before, and answers the step; the key waits", async () => {
    answers["/api/auth/x"] = () => json(PASSKEY_STEP);
    const search = backFromX();
    const pending = JSON.parse(local.getItem(PENDING_LOGIN_KEY)!);
    const opened = await client.openSignIn(search);
    expect(opened).toEqual({
      kind: "step",
      step: PASSKEY_STEP,
      returnTo: "/token/31",
    });
    expect(calls).toEqual([
      {
        method: "POST",
        path: "/api/auth/x",
        body: {
          code: "x-code",
          codeVerifier: pending.codeVerifier,
          publicKey: KEY,
        },
      },
    ]);
    expect(kept()).toMatchObject({
      returnTo: "/token/31",
      publicKey: KEY,
      finished: null,
    });
    // X's pending login is taken; the key is not cleared.
    expect(local.getItem(PENDING_LOGIN_KEY)).toBeNull();
    expect(cleared()).toEqual([]);
    expect(turnkey).not.toContain("storeSession");
  });

  test("a reload goes on with the kept step: X's code isn't sent twice", async () => {
    answers["/api/auth/x"] = () => json(PASSKEY_STEP);
    const search = backFromX();
    await client.openSignIn(search);
    answers["/api/auth/pending"] = () => json(CODE_STEP);
    calls.length = 0;
    // The address still has X's answer (a reload before it was taken out)...
    expect(await client.openSignIn(search)).toEqual({
      kind: "step",
      step: CODE_STEP,
      returnTo: "/token/31",
    });
    // ...or no longer has it.
    expect((await client.openSignIn("")).kind).toBe("step");
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      "GET /api/auth/pending",
      "GET /api/auth/pending",
    ]);
    expect(cleared()).toEqual([]);
  });

  test("another tab's trip to X is left alone", async () => {
    answers["/api/auth/x"] = () => json(PASSKEY_STEP);
    await client.openSignIn(backFromX());
    // Another tab starts a sign-in: its pending login waits for its own answer.
    backFromX("/leaderboard");
    answers["/api/auth/pending"] = () => json(PASSKEY_STEP);
    await client.openSignIn("");
    expect(local.getItem(PENDING_LOGIN_KEY)).not.toBeNull();
    expect(cleared()).toEqual([]);
  });

  test("Bench refusing X's answer: no step is open, so the key goes", async () => {
    answers["/api/auth/x"] = () =>
      json({ error: { code: "rate_limited", message: "Wait a minute." } }, 429);
    const caught = await failure(client.openSignIn(backFromX()));
    expect(caught.code).toBe("rate_limited");
    expect(caught.returnTo).toBe("/token/31");
    expect(kept()).toBeNull();
    expect(cleared()).toHaveLength(1);
  });

  test("no answer at all: the step and its key are kept, to ask again", async () => {
    const caught = await failure(client.openSignIn(backFromX()));
    expect(caught.code).toBe("request_failed");
    expect(kept()).toMatchObject({ publicKey: KEY });
    expect(cleared()).toEqual([]);
    answers["/api/auth/pending"] = () => json(PASSKEY_STEP);
    expect(await client.resumeSignIn()).toEqual(PASSKEY_STEP);
  });

  test("X's answer that doesn't check out opens nothing, and the key goes", async () => {
    backFromX();
    const caught = await failure(
      client.openSignIn("?code=x-code&state=someone-elses")
    );
    expect(caught.code).toBe("x_callback");
    expect(caught.message).toBe("The X sign-in state is invalid");
    expect(caught.returnTo).toBe("/token/31");
    expect(calls).toEqual([]);
    expect(cleared()).toHaveLength(1);
  });

  test("a step Bench no longer holds is forgotten, key and all", async () => {
    answers["/api/auth/x"] = () => json(PASSKEY_STEP);
    await client.openSignIn(backFromX());
    answers["/api/auth/pending"] = () =>
      json({ error: { code: "step_expired", message: "Sign in again." } }, 404);
    const caught = await failure(client.openSignIn(""));
    expect(caught.code).toBe("step_expired");
    // The reload's refusal still knows where the member came from.
    expect(caught.returnTo).toBe("/token/31");
    expect(kept()).toBeNull();
    expect(cleared()).toHaveLength(1);
  });
});

describe("the passkey", () => {
  test("signs Bench's challenge, sent with the step's key; then the session is stored", async () => {
    answers["/api/auth/x"] = () => json(PASSKEY_STEP);
    await client.openSignIn(backFromX());
    answers["/api/auth/passkey"] = () => json(SIGNED_IN);
    calls.length = 0;
    const signedIn = await client.signInWithPasskey(PASSKEY_STEP.options);
    expect(prompts).toEqual(["approve"]);
    expect(calls).toEqual([
      {
        method: "POST",
        path: "/api/auth/passkey",
        body: { assertion: ASSERTION, publicKey: KEY },
      },
    ]);
    expect(cleared()).toEqual([]);
    expect(await client.completeSignIn(signedIn)).toBe("/token/31");
    expect(storedSession).toEqual({
      sessionToken: "eyJ.session.jwt",
      sessionKey: "bench-turnkey",
    });
    expect(turnkey.slice(-2)).toEqual(["storeSession", "setActiveSession"]);
    expect(kept()).toBeNull();
  });

  test("a first passkey goes with the step's key too", async () => {
    answers["/api/auth/x"] = () =>
      json({
        step: "create",
        handle: "lena",
        options: CREATION,
        // A member who has finished signing up: the passkey alone.
        signUp: null,
        emailToConfirm: false,
        expiresAt: PASSKEY_STEP.expiresAt,
      });
    await client.openSignIn(backFromX());
    answers["/api/auth/passkey/create"] = () => json(SIGNED_IN);
    calls.length = 0;
    await client.createFirstPasskey(CREATION);
    expect(prompts).toEqual(["create"]);
    expect(calls).toEqual([
      {
        method: "POST",
        path: "/api/auth/passkey/create",
        body: { attestation: ATTESTATION, publicKey: KEY },
      },
    ]);
  });

  test("the sign-up's passkey line makes the passkey and sends nothing; the form takes it to Bench with the step's key", async () => {
    answers["/api/auth/x"] = () =>
      json({
        step: "create",
        handle: "lena",
        options: CREATION,
        signUp: { benchHandle: "lena", name: "Lena B" },
        emailToConfirm: false,
        expiresAt: PASSKEY_STEP.expiresAt,
      });
    await client.openSignIn(backFromX());
    answers["/api/auth/passkey/create"] = () => json(SIGNED_IN);
    calls.length = 0;
    const created = await client.makeFirstPasskey(CREATION);
    expect(prompts).toEqual(["create"]);
    expect(calls).toEqual([]);
    const form = {
      termsVersion: "v1",
      benchHandle: "lena",
      name: "Lena B",
      email: "lena@example.com",
    };
    await client.finishFirstPasskey(created, { signUp: form });
    expect(prompts).toEqual(["create"]);
    expect(calls).toEqual([
      {
        method: "POST",
        path: "/api/auth/passkey/create",
        body: { attestation: ATTESTATION, publicKey: KEY, signUp: form },
      },
    ]);
    // A phase-1 member's typed address goes the same way, alone (since 2026-11-30).
    calls.length = 0;
    await client.finishFirstPasskey(created, { email: "lena@example.com" });
    expect(calls).toEqual([
      {
        method: "POST",
        path: "/api/auth/passkey/create",
        body: {
          attestation: ATTESTATION,
          publicKey: KEY,
          email: "lena@example.com",
        },
      },
    ]);
  });

  test("a wrong passkey leaves the step and its key", async () => {
    answers["/api/auth/x"] = () => json(PASSKEY_STEP);
    await client.openSignIn(backFromX());
    answers["/api/auth/passkey"] = () =>
      json({ error: { code: "wrong_passkey", message: "Not yours." } }, 403);
    const caught = await failure(
      client.signInWithPasskey(PASSKEY_STEP.options)
    );
    expect(caught.code).toBe("wrong_passkey");
    expect(kept()).not.toBeNull();
    expect(cleared()).toEqual([]);
  });

  test("too many tries end the step here too", async () => {
    answers["/api/auth/x"] = () => json(PASSKEY_STEP);
    await client.openSignIn(backFromX());
    answers["/api/auth/passkey"] = () =>
      json({ error: { code: "too_many_tries", message: "Start over." } }, 403);
    const caught = await failure(
      client.signInWithPasskey(PASSKEY_STEP.options)
    );
    expect(caught.code).toBe("too_many_tries");
    expect(kept()).toBeNull();
    expect(cleared()).toHaveLength(1);
  });

  test("without a step there is no prompt and no request", async () => {
    const caught = await failure(
      client.signInWithPasskey(PASSKEY_STEP.options)
    );
    expect(caught.code).toBe("step_expired");
    expect(prompts).toEqual([]);
    expect(calls).toEqual([]);
  });

  test("a waiting replacement is kept, so a reload shows it again", async () => {
    answers["/api/auth/x"] = () => json(PASSKEY_STEP);
    await client.openSignIn(backFromX());
    await client.completeSignIn({ ...SIGNED_IN, replacement: REPLACEMENT });
    expect(await client.openSignIn("")).toEqual({
      kind: "signed_in",
      replacement: REPLACEMENT,
      returnTo: "/token/31",
    });
    client.forgetSignIn();
    expect(kept()).toBeNull();
  });

  test("a tab that refuses sessionStorage still carries the step on the page", async () => {
    sessionBlocked = true;
    answers["/api/auth/x"] = () => json(PASSKEY_STEP);
    await client.openSignIn(backFromX());
    answers["/api/auth/passkey"] = () => json(SIGNED_IN);
    calls.length = 0;
    await client.signInWithPasskey(PASSKEY_STEP.options);
    expect(calls[0].body).toEqual({ assertion: ASSERTION, publicKey: KEY });
  });
});

describe("a lost passkey", () => {
  test("a code, the code, a new passkey: then the step ends without a session, key and all", async () => {
    answers["/api/auth/x"] = () => json(PASSKEY_STEP);
    await client.openSignIn(backFromX());
    answers["/api/auth/recovery/code"] = () => json(CODE_STEP);
    answers["/api/auth/recovery/confirm"] = () => json(NEW_PASSKEY_STEP);
    answers["/api/auth/recovery/passkey"] = () =>
      json({
        step: "recovery_requested",
        activatesAt: REPLACEMENT.activatesAt,
      });
    calls.length = 0;
    expect(await client.requestRecoveryCode()).toEqual(CODE_STEP);
    expect(await client.confirmRecoveryCode("12345678")).toEqual(
      NEW_PASSKEY_STEP
    );
    expect(cleared()).toEqual([]);
    expect(await client.createRecoveryPasskey(CREATION)).toEqual({
      step: "recovery_requested",
      activatesAt: REPLACEMENT.activatesAt,
    });
    expect(calls).toEqual([
      { method: "POST", path: "/api/auth/recovery/code", body: {} },
      {
        method: "POST",
        path: "/api/auth/recovery/confirm",
        body: { code: "12345678" },
      },
      {
        method: "POST",
        path: "/api/auth/recovery/passkey",
        body: { attestation: ATTESTATION },
      },
    ]);
    expect(turnkey).not.toContain("storeSession");
    expect(kept()).toBeNull();
    expect(cleared()).toHaveLength(1);
  });

  test("what isn't eight digits never reaches Bench, six included", async () => {
    answers["/api/auth/x"] = () => json(PASSKEY_STEP);
    await client.openSignIn(backFromX());
    calls.length = 0;
    for (const typed of ["1234567", "123456", "123456789", "1234567a"]) {
      const caught = await failure(client.confirmRecoveryCode(typed));
      expect(caught.code).toBe("code_wrong");
      expect(caught.message).toBe("Enter the 8 digits from the mail.");
    }
    expect(calls).toEqual([]);
  });

  test("a mail that can't go out leaves the step as it was", async () => {
    answers["/api/auth/x"] = () => json(NEW_PASSKEY_STEP);
    await client.openSignIn(backFromX());
    answers["/api/auth/recovery/passkey"] = () =>
      json({ error: { code: "mail_unavailable", message: "Try later." } }, 503);
    const caught = await failure(client.createRecoveryPasskey(CREATION));
    expect(caught.code).toBe("mail_unavailable");
    expect(kept()).not.toBeNull();
    expect(cleared()).toEqual([]);
  });
});

describe("leaving", () => {
  test("abandoning clears the step, X's pending login and the key", async () => {
    answers["/api/auth/x"] = () => json(PASSKEY_STEP);
    await client.openSignIn(backFromX());
    backFromX();
    await client.abandonSignIn();
    expect(kept()).toBeNull();
    expect(local.getItem(PENDING_LOGIN_KEY)).toBeNull();
    expect(cleared()).toHaveLength(1);
  });
});
