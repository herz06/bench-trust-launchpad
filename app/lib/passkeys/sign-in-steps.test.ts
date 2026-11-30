import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "bun:test";
import {
  askBench,
  DEVICE_HAS_PASSKEY,
  fallbackMessage,
  fromX,
  handleLabel,
  momentLabel,
  parseSignInMemo,
  readPasskeyError,
  readReplacementRequested,
  readSignedIn,
  readSignInStep,
  refusalOf,
  refusalOutcome,
  REPLACEMENT_DAYS,
  resendWait,
  SIGN_IN_START,
  SIGNED_IN_NOTICE_MS,
  signInAfter,
  signInOpening,
  signInView,
  SignInError,
  stepIsOver,
  type SignInErrorCode,
  type SignInEvent,
  type SignInMemo,
  type SignInPage,
  type SignInParagraph,
} from "./sign-in-steps";
import { SIGN_IN_PAGE_PATH, STOP_PAGE } from "./page-paths";
import {
  PASSKEY_ERROR_CODES,
  SIGN_IN_STEP_MS,
  STOP_PAGE_PATH,
  type AssertionOptionsJSON,
  type CreationOptionsJSON,
  type SignInStep,
} from "./wire";

// ---------------------------------------------------------------- what Bench answers, made up

const CHALLENGE = "c".repeat(43);
const CREDENTIAL = "Y3JlZGVudGlhbC0x";

const ASSERTION_OPTIONS: AssertionOptionsJSON = {
  challenge: CHALLENGE,
  rpId: "bench.markets",
  allowCredentials: [{ id: CREDENTIAL, transports: ["internal", "hybrid"] }],
  timeoutMs: 120_000,
};

const CREATION_OPTIONS: CreationOptionsJSON = {
  challenge: CHALLENGE,
  rpId: "bench.markets",
  rpName: "Bench",
  user: { id: "dXNlci1pZA", name: "lena", displayName: "Lena" },
  excludeCredentials: [],
  timeoutMs: 120_000,
};

const EXPIRES = "2026-12-02T14:15:00.000Z";
const REPLACEMENT = {
  requestedAt: "2026-12-02T14:05:00.000Z",
  activatesAt: "2026-12-09T14:05:00.000Z",
};

const PASSKEY_STEP: SignInStep = {
  step: "passkey",
  handle: "lena",
  options: ASSERTION_OPTIONS,
  replacement: null,
  recoveryEmail: "l•••@example.com",
  expiresAt: EXPIRES,
};
/** A first passkey for a member who has finished signing up and has a proven address: it comes alone. */
const CREATE_STEP: SignInStep = {
  step: "create",
  handle: "lena",
  options: CREATION_OPTIONS,
  signUp: null,
  emailToConfirm: false,
  expiresAt: EXPIRES,
};
/** A new member's first passkey: a line of the sign-up's form (since 2026-11-30). */
const SIGN_UP_STEP: SignInStep = {
  step: "create",
  handle: "lena",
  options: CREATION_OPTIONS,
  signUp: { benchHandle: "lena", name: "Lena B" },
  emailToConfirm: false,
  expiresAt: EXPIRES,
};
const CODE_STEP: SignInStep = {
  step: "recovery_code",
  handle: "lena",
  sentTo: "l•••@example.com",
  resendAt: "2026-12-02T14:06:00.000Z",
  expiresAt: EXPIRES,
};
const NEW_PASSKEY_STEP: SignInStep = {
  step: "recovery_passkey",
  handle: "lena",
  options: CREATION_OPTIONS,
  expiresAt: EXPIRES,
};
const STEPS = [PASSKEY_STEP, CREATE_STEP, CODE_STEP, NEW_PASSKEY_STEP];

/** Every code a refusal can carry: Bench's and the browser's own. */
const ALL_CODES: SignInErrorCode[] = [
  ...PASSKEY_ERROR_CODES,
  "request_failed",
  "unreadable",
  "x_callback",
  "prompt_failed",
  "storage_blocked",
  "passkey_needed",
];

const after = (...events: SignInEvent[]): SignInPage =>
  events.reduce(signInAfter, SIGN_IN_START);
const opened = (step: SignInStep, returnTo = "/token/31"): SignInEvent => ({
  kind: "opened",
  step,
  returnTo,
});
const refused = (code: SignInErrorCode, message = `Refused: ${code}.`) =>
  ({ kind: "refused", code, message }) as const;

const NOW = Date.parse("2026-12-02T14:05:18.000Z");
const CONTEXT = { now: NOW, host: "bench.markets", timeZone: "UTC" };
const view = (page: SignInPage, context = CONTEXT) => signInView(page, context);
const plain = (text: SignInParagraph[]) =>
  text.map((paragraph) =>
    typeof paragraph === "string"
      ? paragraph
      : `${paragraph.before}${paragraph.link.label}${paragraph.after}`
  );

// ---------------------------------------------------------------- reading Bench's answers

describe("Bench's answers", () => {
  test("each step reads as it was sent", () => {
    for (const step of STEPS)
      expect(readSignInStep(JSON.parse(JSON.stringify(step)))).toEqual(step);
    const waiting = { ...PASSKEY_STEP, replacement: REPLACEMENT };
    expect(readSignInStep(waiting)).toEqual(waiting);
    const noEmail = { ...PASSKEY_STEP, recoveryEmail: null };
    expect(readSignInStep(noEmail)).toEqual(noEmail);
  });

  test("what isn't a step is refused, so the page never draws half of one", () => {
    const broken: unknown[] = [
      null,
      "passkey",
      {},
      { ...PASSKEY_STEP, step: "recovery_requested" },
      { ...PASSKEY_STEP, options: undefined },
      {
        ...PASSKEY_STEP,
        options: { ...ASSERTION_OPTIONS, challenge: "short" },
      },
      {
        ...PASSKEY_STEP,
        options: { ...ASSERTION_OPTIONS, challenge: `${"c".repeat(42)}=` },
      },
      { ...PASSKEY_STEP, handle: "" },
      { ...PASSKEY_STEP, expiresAt: "soon" },
      { ...PASSKEY_STEP, replacement: { requestedAt: "x", activatesAt: "y" } },
      { ...CREATE_STEP, options: ASSERTION_OPTIONS },
      { ...CODE_STEP, sentTo: "" },
      { ...CODE_STEP, resendAt: undefined },
      {
        ...PASSKEY_STEP,
        options: {
          ...ASSERTION_OPTIONS,
          allowCredentials: [
            { id: CREDENTIAL, transports: ["carrier-pigeon"] },
          ],
        },
      },
    ];
    for (const json of broken) expect(readSignInStep(json)).toBeNull();
  });

  test("keys Bench doesn't send are dropped", () => {
    expect(readSignInStep({ ...CREATE_STEP, sessionJwt: "nope" })).toEqual(
      CREATE_STEP
    );
  });

  test("a sign-in's end and a lost passkey's end", () => {
    const signedIn = {
      sessionJwt: "eyJ.session.jwt",
      expiresAt: "2026-12-31T00:00:00.000Z",
      replacement: null,
      replaced: false,
    };
    expect(readSignedIn(signedIn)).toEqual(signedIn);
    expect(readSignedIn({ ...signedIn, replaced: true })).toEqual({
      ...signedIn,
      replaced: true,
    });
    // Without it, or with anything else there, it isn't Bench's answer.
    expect(readSignedIn({ ...signedIn, replaced: undefined })).toBeNull();
    expect(readSignedIn({ ...signedIn, replaced: "yes" })).toBeNull();
    expect(readSignedIn({ ...signedIn, replacement: REPLACEMENT })).toEqual({
      ...signedIn,
      replacement: REPLACEMENT,
    });
    expect(readSignedIn({ ...signedIn, sessionJwt: "" })).toBeNull();
    expect(readSignedIn(PASSKEY_STEP)).toBeNull();
    const requested = {
      step: "recovery_requested",
      activatesAt: REPLACEMENT.activatesAt,
    };
    expect(readReplacementRequested(requested)).toEqual(
      requested as ReturnType<typeof readReplacementRequested>
    );
    expect(
      readReplacementRequested({ ...requested, step: "recovery_code" })
    ).toBeNull();
    expect(readReplacementRequested({ step: "recovery_requested" })).toBeNull();
  });

  test("a refusal: Bench's code and sentence, a full stop added", () => {
    expect(
      readPasskeyError({
        error: { code: "wrong_passkey", message: "That passkey isn't yours" },
      })
    ).toEqual({ code: "wrong_passkey", message: "That passkey isn't yours." });
  });

  test("a refusal without a sentence gets the code's own", () => {
    expect(readPasskeyError({ error: { code: "code_expired" } })).toEqual({
      code: "code_expired",
      message: fallbackMessage("code_expired"),
    });
  });

  test("a code Bench doesn't have, or no body at all, counts as no answer", () => {
    for (const json of [
      null,
      "Bad Gateway",
      { error: "nope" },
      { error: { code: "made_up", message: "Something" } },
    ])
      expect(readPasskeyError(json).code).toBe("request_failed");
  });

  test("a long sentence is cut", () => {
    const { message } = readPasskeyError({
      error: { code: "forbidden", message: "x".repeat(1000) },
    });
    expect(message.length).toBeLessThanOrEqual(401);
  });

  test("every code has a sentence of its own", () => {
    for (const code of ALL_CODES)
      expect(fallbackMessage(code)).toMatch(/^[A-Z].*[.]$/);
  });
});

describe("a request to Bench", () => {
  type Call = { path: string; init: RequestInit };
  const bench = (answer: () => Response | Promise<Response>) => {
    const calls: Call[] = [];
    return {
      calls,
      fetch: async (path: string, init?: RequestInit) => {
        calls.push({ path, init: init ?? {} });
        return answer();
      },
    };
  };
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  const failure = (work: Promise<unknown>) =>
    work.then(
      () => {
        throw new Error("expected a failure");
      },
      (caught: unknown) => caught as SignInError
    );

  test("asks with GET when there is no body, and reads the answer", async () => {
    const server = bench(() => json(PASSKEY_STEP));
    expect(
      await askBench(
        server.fetch,
        "/api/auth/pending",
        undefined,
        readSignInStep
      )
    ).toEqual(PASSKEY_STEP);
    expect(server.calls).toEqual([
      {
        path: "/api/auth/pending",
        init: { method: "GET", cache: "no-store" },
      },
    ]);
  });

  test("sends a body as JSON with POST", async () => {
    const server = bench(() => json(CODE_STEP));
    await askBench(server.fetch, "/api/auth/recovery/code", {}, readSignInStep);
    expect(server.calls[0].init.method).toBe("POST");
    expect(server.calls[0].init.body).toBe("{}");
    expect(server.calls[0].init.headers).toEqual({
      "content-type": "application/json",
    });
  });

  test("a refusal throws Bench's code and sentence", async () => {
    const server = bench(() =>
      json(
        { error: { code: "step_expired", message: "Sign in with X again." } },
        404
      )
    );
    const caught = await failure(
      askBench(server.fetch, "/api/auth/pending", undefined, readSignInStep)
    );
    expect(caught).toBeInstanceOf(SignInError);
    expect(caught.code).toBe("step_expired");
    expect(caught.message).toBe("Sign in with X again.");
  });

  test("no answer at all is request_failed", async () => {
    const caught = await failure(
      askBench(
        async () => {
          throw new TypeError("Failed to fetch");
        },
        "/api/auth/passkey",
        {},
        readSignedIn
      )
    );
    expect(caught.code).toBe("request_failed");
    expect(caught.message).toBe(fallbackMessage("request_failed"));
  });

  test("an error page that isn't Bench's is request_failed", async () => {
    const server = bench(
      () => new Response("<html>502</html>", { status: 502 })
    );
    const caught = await failure(
      askBench(server.fetch, "/api/auth/x", {}, readSignInStep)
    );
    expect(caught.code).toBe("request_failed");
  });

  test("an answer that can't be read is unreadable, never taken as a step", async () => {
    const server = bench(() => json({ step: "passkey" }));
    const caught = await failure(
      askBench(server.fetch, "/api/auth/x", {}, readSignInStep)
    );
    expect(caught.code).toBe("unreadable");
  });
});

// ---------------------------------------------------------------- what refusals leave

describe("what a refusal leaves of the step", () => {
  test("each code has its outcome", () => {
    const outcomes = Object.fromEntries(
      ALL_CODES.map((code) => [code, refusalOutcome(code)])
    );
    expect(outcomes).toEqual({
      bad_request: "restart",
      forbidden: "restart",
      not_configured: "restart",
      signed_out: "restart",
      rate_limited: "stay",
      step_expired: "restart",
      wrong_passkey: "stay",
      too_many_tries: "restart",
      passkey_refused: "stay",
      has_passkey: "refresh",
      no_email: "no_email",
      // A new address waits its 7 days: said on the step, which stays.
      address_new: "stay",
      code_wrong: "stay",
      code_expired: "stay",
      code_limit: "restart",
      mail_unavailable: "stay",
      // Settings' own: no sign-in step answers it.
      no_passkey: "restart",
      // The bot check at X: the X step is over.
      bot_check: "restart",
      wallet_mismatch: "restart",
      barred: "restart",
      // The sign-up's form, refused: put right on the step, the passkey kept.
      sign_up_refused: "stay",
      sign_in_failed: "restart",
      request_failed: "stay",
      unreadable: "restart",
      x_callback: "restart",
      prompt_failed: "stay",
      storage_blocked: "restart",
      // Continue before the passkey line: the step stays.
      passkey_needed: "stay",
    });
  });

  test("anything a press throws becomes a refusal", () => {
    expect(
      refusalOf(new SignInError("Wrong code.", "code_wrong", "/token/31"))
    ).toEqual({
      code: "code_wrong",
      message: "Wrong code.",
      returnTo: "/token/31",
    });
    expect(refusalOf(new Error("IndexedDB is gone"))).toEqual({
      code: "sign_in_failed",
      message: "IndexedDB is gone.",
      returnTo: null,
    });
    expect(refusalOf("nope")).toEqual({
      code: "sign_in_failed",
      message: fallbackMessage("sign_in_failed"),
      returnTo: null,
    });
  });

  test("only a step that ran out or had too many tries is forgotten at once", () => {
    expect(ALL_CODES.filter(stepIsOver)).toEqual([
      "step_expired",
      "too_many_tries",
    ]);
  });

  test("no refusal, on any step, leads to a session or a finished request", () => {
    for (const step of STEPS)
      for (const code of ALL_CODES) {
        const page = after(opened(step), refused(code));
        expect(["step", "failed"]).toContain(page.screen.at);
      }
  });
});

// ---------------------------------------------------------------- what the tab keeps

describe("what the tab keeps of a step", () => {
  const START = Date.parse("2026-12-02T14:00:00.000Z");
  const MEMO: SignInMemo = {
    returnTo: "/token/31",
    publicKey: `02${"ab".repeat(32)}`,
    startedAt: START,
    finished: null,
  };
  const raw = (memo: unknown) => JSON.stringify(memo);

  test("reads back as written", () => {
    expect(parseSignInMemo(raw(MEMO), START + 60_000)).toEqual(MEMO);
    const finished = {
      ...MEMO,
      finished: { replacement: REPLACEMENT, at: START },
    };
    expect(parseSignInMemo(raw(finished), START + 60_000)).toEqual(finished);
  });

  test("nothing, or something broken, is nothing", () => {
    for (const text of [
      null,
      "",
      "{",
      raw({ ...MEMO, publicKey: "04abc" }),
      raw({ ...MEMO, startedAt: "today" }),
      raw({ ...MEMO, finished: { replacement: {}, at: START } }),
    ])
      expect(parseSignInMemo(text, START)).toBeNull();
  });

  test("an open step older than any step lives is gone; a finished one stays", () => {
    const late = START + SIGN_IN_STEP_MS + 61_000;
    expect(parseSignInMemo(raw(MEMO), late)).toBeNull();
    expect(
      parseSignInMemo(
        raw({ ...MEMO, finished: { replacement: REPLACEMENT, at: START } }),
        late
      )
    ).not.toBeNull();
  });

  test("a step from the future is nothing", () => {
    expect(parseSignInMemo(raw(MEMO), START - 120_000)).toBeNull();
  });

  test("where it returns to is a path of Bench's own", () => {
    for (const returnTo of ["//evil.example", "https://evil.example", "/\\x"])
      expect(parseSignInMemo(raw({ ...MEMO, returnTo }), START)?.returnTo).toBe(
        "/"
      );
  });

  test("X's answer is in the address only with a code, a state or an error", () => {
    expect(fromX("?code=abc&state=xyz")).toBe(true);
    expect(fromX("?error=access_denied&state=xyz")).toBe(true);
    expect(fromX("")).toBe(false);
    expect(fromX("?utm_source=mail")).toBe(false);
  });

  test("the callback page opens on X's answer only beside its pending login", () => {
    const finished = {
      ...MEMO,
      finished: { replacement: REPLACEMENT, at: START },
    };
    const open = (
      fromXAnswer: boolean,
      pendingLogin: boolean,
      memo: SignInMemo | null,
      now = START + 1_000
    ) => signInOpening({ fromX: fromXAnswer, pendingLogin, memo, now });
    // A first load, straight from X.
    expect(open(true, true, null)).toBe("x");
    // A new trip to X in a tab that kept an older step: the new one wins.
    expect(open(true, true, MEMO)).toBe("x");
    expect(open(true, true, finished)).toBe("x");
    // A reload: X's code in the address was spent by the first load.
    expect(open(true, false, MEMO)).toBe("resume");
    expect(open(false, false, MEMO)).toBe("resume");
    // Another tab's trip to X in progress is left alone.
    expect(open(false, true, MEMO)).toBe("resume");
    // After signing in with a replacement waiting.
    expect(open(false, false, finished)).toBe("notice");
    expect(open(true, false, finished)).toBe("notice");
    expect(open(false, false, finished, START + SIGNED_IN_NOTICE_MS)).toBe(
      "leave"
    );
    // Nothing kept: X's answer, or the old message that the sign-in expired.
    expect(open(false, false, null)).toBe("x");
  });
});

// ---------------------------------------------------------------- the page's steps

describe("the callback page", () => {
  test("the gates' list of their pages names the same addresses", () => {
    expect(STOP_PAGE).toBe(STOP_PAGE_PATH);
    expect(SIGN_IN_PAGE_PATH).toBe("/auth/turnkey/callback");
  });

  test("opens on the loader, as before", () => {
    const shown = view(SIGN_IN_START);
    expect(shown.title).toBe("Connecting your X account...");
    expect(shown.loading).toBe(true);
    expect(shown.primary).toBeNull();
  });

  test("a browser without passkeys is told where to sign in", () => {
    const shown = view(after({ kind: "unsupported" }));
    expect(shown.title).toBe("Passkeys don't work in this browser");
    expect(shown.text).toEqual([
      "Signing in to Bench needs a passkey, and this browser can't use one. In-app browsers, X's among them, often can't.",
      "Open bench.markets in Safari or Chrome to sign in.",
    ]);
    expect(shown.primary?.action).toBe("home");
  });

  test("remembers where the member came from, but only a path of Bench's own", () => {
    expect(after(opened(PASSKEY_STEP, "/token/31")).returnTo).toBe("/token/31");
    expect(after(opened(PASSKEY_STEP, "//evil.example")).returnTo).toBe("/");
  });
});

describe("the passkey's step", () => {
  const page = after(opened(PASSKEY_STEP));

  test("greets the member and asks for the passkey", () => {
    const shown = view(page);
    expect(shown.title).toBe("Welcome back, @lena");
    expect(shown.text).toEqual([
      "Confirm it's you with your passkey. Bench asks for it each time you sign in on a new browser.",
    ]);
    expect(shown.notice).toBeNull();
    expect(shown.primary).toEqual({
      action: "approve",
      label: "Continue with your passkey",
      disabled: false,
    });
    expect(shown.secondary.map((b) => [b.action, b.label])).toEqual([
      ["lost", "Lost your passkey?"],
      ["home", "Cancel"],
    ]);
  });

  test("a handle that comes with its @ gets no second one", () => {
    expect(handleLabel("@lena")).toBe("@lena");
    expect(handleLabel("lena")).toBe("@lena");
  });

  test("a waiting replacement is shown on the step, in the member's time", () => {
    const shown = view(
      after(opened({ ...PASSKEY_STEP, replacement: REPLACEMENT }))
    );
    expect(shown.notice).toBe(
      "A new passkey was requested on Dec 2, 14:05. It works from Dec 9, 14:05 and then replaces yours, unless you stop it once you're signed in."
    );
  });

  test("while the prompt is open every button waits", () => {
    const shown = view(signInAfter(page, { kind: "busy", busy: "passkey" }));
    expect(shown.primary?.label).toBe("Waiting for your passkey…");
    expect([shown.primary, ...shown.secondary].every((b) => b?.disabled)).toBe(
      true
    );
  });

  test("a wrong passkey: the step stays, with Bench's sentence", () => {
    const next = after(
      opened(PASSKEY_STEP),
      { kind: "busy", busy: "passkey" },
      refused("wrong_passkey", "That passkey isn't one of yours.")
    );
    const shown = view(next);
    expect(next.screen.at).toBe("step");
    expect(shown.error).toBe("That passkey isn't one of yours.");
    expect(shown.primary?.disabled).toBe(false);
  });

  test("too many tries, or a step that ran out: sign in with X again", () => {
    for (const code of ["too_many_tries", "step_expired"] as const) {
      const shown = view(
        after(opened(PASSKEY_STEP), refused(code, "Sign in with X again."))
      );
      expect(shown.title).toBe("Sign-in failed");
      expect(shown.text).toEqual(["Sign in with X again."]);
      expect(shown.primary).toEqual({
        action: "restart",
        label: "Sign in with X again",
        disabled: false,
      });
      expect(shown.secondary.map((b) => b.action)).toEqual(["home"]);
    }
  });

  test("a prompt that didn't finish says where else to sign in", () => {
    const shown = view(
      after(
        opened(PASSKEY_STEP),
        refused(
          "prompt_failed",
          "The passkey prompt was cancelled or timed out"
        )
      )
    );
    expect(shown.error).toBe(
      "The passkey prompt was cancelled or timed out. If no prompt appeared, sign in from Safari or Chrome instead."
    );
  });

  test("the next press clears the last refusal", () => {
    const next = after(opened(PASSKEY_STEP), refused("wrong_passkey"), {
      kind: "busy",
      busy: "passkey",
    });
    expect(view(next).error).toBeNull();
  });
});

describe("a first passkey", () => {
  test("says why, in a few words", () => {
    const shown = view(after(opened(CREATE_STEP)));
    expect(shown.title).toBe("Create your passkey");
    expect(shown.text).toEqual([
      "Welcome, @lena. Bench now asks for a passkey each time you sign in on a new browser.",
      "It stays on this device: Face ID, Touch ID or Windows Hello.",
    ]);
    expect(shown.primary?.label).toBe("Create your passkey");
    expect(
      view(after(opened(CREATE_STEP), { kind: "busy", busy: "create" })).primary
        ?.label
    ).toBe("Creating your passkey…");
  });

  test("a member who has a passkey after all: Bench is asked again, and its step shown with why", () => {
    const refreshing = after(
      opened(CREATE_STEP),
      { kind: "busy", busy: "create" },
      refused("has_passkey", "Your account already has a passkey.")
    );
    expect(refreshing.screen).toMatchObject({ at: "step", busy: "refresh" });
    expect(view(refreshing).primary?.disabled).toBe(true);
    const shown = view(
      signInAfter(refreshing, { kind: "refreshed", step: PASSKEY_STEP })
    );
    expect(shown.title).toBe("Welcome back, @lena");
    expect(shown.error).toBe("Your account already has a passkey.");
    expect(shown.primary?.disabled).toBe(false);
  });

  test("a passkey Bench can't use: the step stays", () => {
    const next = after(opened(CREATE_STEP), refused("passkey_refused"));
    expect(next.screen).toMatchObject({
      at: "step",
      error: "Refused: passkey_refused.",
    });
  });
});

/** A phase-1 member's first passkey: no address Bench proved, so an email field beside the passkey's line. */
const PHASE_ONE_STEP: SignInStep = {
  step: "create",
  handle: "lena",
  options: CREATION_OPTIONS,
  signUp: null,
  emailToConfirm: true,
  expiresAt: EXPIRES,
};

describe("a phase-1 member's first passkey, with the email they type (since 2026-11-30)", () => {
  test("the email field and the passkey's line; Continue", () => {
    expect(readSignInStep(PHASE_ONE_STEP)).toEqual(PHASE_ONE_STEP);
    const shown = view(after(opened(PHASE_ONE_STEP)));
    expect(shown.title).toBe("Welcome back, @lena");
    expect(shown.text).toEqual(["Add your email and create your passkey."]);
    expect(shown.signUpForm).toEqual({
      emailOnly: true,
      passkeyReady: false,
      passkeyBusy: false,
      disabled: false,
      termsLine: false,
    });
    expect(shown.primary).toEqual({
      action: "sign_up",
      label: "Continue",
      disabled: false,
    });
  });

  test("the step says only that an address is to be typed, never one: an address in it is dropped or refused (T-02-1-V1)", () => {
    expect(
      readSignInStep({ ...PHASE_ONE_STEP, emailOnFile: "l•••@e•••.com" })
    ).toEqual(PHASE_ONE_STEP);
    expect(
      readSignInStep({ ...PHASE_ONE_STEP, emailToConfirm: "lena@old.example" })
    ).toBeNull();
  });

  test("neither line can be skipped: Continue says which; once the passkey is made, it is ready", () => {
    const noEmail = after(
      opened(PHASE_ONE_STEP),
      refused("sign_up_refused", "That doesn't look like an email address.")
    );
    expect(noEmail.screen).toMatchObject({
      at: "step",
      error: "That doesn't look like an email address.",
    });
    const needed = after(
      opened(PHASE_ONE_STEP),
      refused("passkey_needed", "Set up your passkey first.")
    );
    expect(needed.screen).toMatchObject({
      at: "step",
      passkeyReady: false,
      error: "Set up your passkey first.",
    });
    const ready = signInAfter(needed, { kind: "passkey_made" });
    expect(view(ready).signUpForm).toMatchObject({
      emailOnly: true,
      passkeyReady: true,
    });
    expect(view(ready).error).toBeNull();
  });
});

describe("the sign-up's form, with the passkey as its last line (since 2026-11-30)", () => {
  test("a new member's first passkey comes with the form", () => {
    expect(readSignInStep(SIGN_UP_STEP)).toEqual(SIGN_UP_STEP);
    const shown = view(after(opened(SIGN_UP_STEP)));
    expect(shown.title).toBe("Set up your account");
    expect(shown.text).toEqual([
      "Welcome, @lena. Choose your Bench handle, add your name and email, and create your passkey.",
    ]);
    expect(shown.signUpForm).toEqual({
      emailOnly: false,
      passkeyReady: false,
      passkeyBusy: false,
      disabled: false,
      termsLine: false,
    });
    expect(shown.primary).toEqual({
      action: "sign_up",
      label: "Continue",
      disabled: false,
    });
    // A member who has finished and has a proven address: no form.
    expect(view(after(opened(CREATE_STEP))).signUpForm).toBeNull();
  });

  test("the passkey line: its prompt, then ready, with nothing sent", () => {
    const prompting = after(opened(SIGN_UP_STEP), {
      kind: "busy",
      busy: "create",
    });
    expect(view(prompting).signUpForm).toMatchObject({
      passkeyBusy: true,
      disabled: true,
    });
    expect(view(prompting).primary?.disabled).toBe(true);
    const ready = signInAfter(prompting, { kind: "passkey_made" });
    expect(ready.screen).toMatchObject({ passkeyReady: true, busy: null });
    expect(view(ready).signUpForm).toMatchObject({
      passkeyReady: true,
      passkeyBusy: false,
      disabled: false,
    });
    expect(view(ready).primary?.label).toBe("Continue");
    expect(
      view(signInAfter(ready, { kind: "busy", busy: "sign_up" })).primary
    ).toEqual({ action: "sign_up", label: "Saving…", disabled: true });
  });

  test("Continue without the passkey: the step stays and says it comes first", () => {
    const next = after(
      opened(SIGN_UP_STEP),
      refused("passkey_needed", "Set up your passkey first.")
    );
    expect(next.screen).toMatchObject({
      at: "step",
      passkeyReady: false,
      error: "Set up your passkey first.",
    });
    expect(fallbackMessage("passkey_needed")).toBe(
      "Set up your passkey first."
    );
  });

  test("a refusal of the form keeps the passkey; Bench refusing the passkey drops it; a new step too", () => {
    const ready = after(opened(SIGN_UP_STEP), { kind: "passkey_made" });
    const taken = signInAfter(
      ready,
      refused("sign_up_refused", "That handle is taken. Choose another.")
    );
    expect(taken.screen).toMatchObject({
      at: "step",
      passkeyReady: true,
      error: "That handle is taken. Choose another.",
    });
    for (const code of ["passkey_refused", "wrong_passkey"] as const)
      expect(signInAfter(ready, refused(code)).screen).toMatchObject({
        passkeyReady: false,
      });
    expect(
      signInAfter(ready, { kind: "refreshed", step: SIGN_UP_STEP }).screen
    ).toMatchObject({ passkeyReady: false });
  });

  test("a passkey made is only for a first passkey's step", () => {
    const onPasskey = after(opened(PASSKEY_STEP));
    expect(signInAfter(onPasskey, { kind: "passkey_made" })).toBe(onPasskey);
  });

  test("the terms' line where this browser didn't accept them before signing in", () => {
    const page = after(opened(SIGN_UP_STEP));
    expect(
      signInView(page, { ...CONTEXT, termsAcceptedHere: false }).signUpForm
        ?.termsLine
    ).toBe(true);
    expect(
      signInView(page, { ...CONTEXT, termsAcceptedHere: true }).signUpForm
        ?.termsLine
    ).toBe(false);
  });
});

describe("a lost passkey", () => {
  test("first says what happens: a code, a new passkey, 7 days", () => {
    const shown = view(after(opened(PASSKEY_STEP), { kind: "lost" }));
    expect(shown.title).toBe("Lost your passkey?");
    expect(shown.text).toEqual([
      "We'll send an 8-digit code to l•••@example.com. With it you create a new passkey on this device.",
      `It works ${REPLACEMENT_DAYS} days later and then replaces your passkey: you can't sign in with it before then. Until then your passkey still works, and it can stop the new one.`,
      "On a computer, a passkey on your phone works too: choose it in the prompt and scan the QR code.",
    ]);
    expect(REPLACEMENT_DAYS).toBe(7);
    expect(shown.primary?.action).toBe("send_code");
    expect(shown.secondary.map((b) => b.action)).toEqual(["back"]);
  });

  test("a replacement already waiting: asking again starts the days over", () => {
    const shown = view(
      after(opened({ ...PASSKEY_STEP, replacement: REPLACEMENT }), {
        kind: "lost",
      })
    );
    expect(shown.notice).toBe(
      "A new passkey is already waiting: it works from Dec 9, 14:05. Asking again starts the 7 days over."
    );
  });

  test("without a confirmed email it says plainly that it can't be replaced", () => {
    const shown = view(
      after(opened({ ...PASSKEY_STEP, recoveryEmail: null }), { kind: "lost" })
    );
    expect(shown.text[0]).toBe(
      "Your account has no confirmed email address Bench can send a code to, so your passkey can't be replaced. Confirm your address in Settings, under Email, while you can still sign in."
    );
    expect(shown.primary?.action).toBe("back");
    expect(shown.secondary).toEqual([]);
  });

  test("the same when Bench says so on the code's request", () => {
    const next = after(
      opened(PASSKEY_STEP),
      { kind: "lost" },
      { kind: "busy", busy: "send_code" },
      refused("no_email")
    );
    expect(view(next).text[0]).toStartWith(
      "Your account has no confirmed email address"
    );
  });

  test("Back returns to the passkey", () => {
    const back = after(
      opened(PASSKEY_STEP),
      { kind: "lost" },
      { kind: "back" }
    );
    expect(view(back).primary?.action).toBe("approve");
  });

  test("only the passkey's step has a lost passkey", () => {
    for (const step of [CREATE_STEP, CODE_STEP, NEW_PASSKEY_STEP])
      expect(after(opened(step), { kind: "lost" })).toEqual(
        after(opened(step))
      );
  });

  test("a mail that can't go out changes nothing: the step stays", () => {
    const next = after(
      opened(PASSKEY_STEP),
      { kind: "lost" },
      { kind: "busy", busy: "send_code" },
      refused("mail_unavailable", "The mail couldn't be sent.")
    );
    expect(next.screen).toMatchObject({ at: "step", lost: true });
    expect(view(next).error).toBe("The mail couldn't be sent.");
  });

  describe("the code", () => {
    const codePage = after(
      opened(PASSKEY_STEP),
      { kind: "lost" },
      { kind: "busy", busy: "send_code" },
      { kind: "step", step: CODE_STEP }
    );

    test("says where it went, with a field for it", () => {
      const shown = view(codePage);
      expect(shown.title).toBe("Enter the code");
      expect(shown.text).toEqual([
        "We sent an 8-digit code to l•••@example.com.",
      ]);
      expect(shown.codeField).toBe(true);
      expect(shown.primary).toEqual({
        action: "confirm_code",
        label: "Confirm",
        disabled: false,
      });
      expect(codePage.sentTo).toBe("l•••@example.com");
    });

    test("a new code waits for resendAt", () => {
      const resend = (now: number) =>
        view(codePage, { ...CONTEXT, now }).secondary[0];
      expect(resend(NOW)).toEqual({
        action: "resend_code",
        label: "New code in 42 s",
        disabled: true,
      });
      expect(resend(Date.parse("2026-12-02T14:03:00.000Z")).label).toBe(
        "New code at 14:06"
      );
      expect(resend(Date.parse(CODE_STEP.resendAt))).toEqual({
        action: "resend_code",
        label: "Send a new code",
        disabled: false,
      });
      // Before the page has read the clock, it waits too.
      expect(resend(0).disabled).toBe(true);
    });

    test("a new code says it is on its way", () => {
      const again = after(
        opened(CODE_STEP),
        { kind: "busy", busy: "send_code" },
        {
          kind: "step",
          step: { ...CODE_STEP, resendAt: "2026-12-02T14:07:00.000Z" },
        }
      );
      expect(view(again).note).toBe("A new code is on its way.");
    });

    test("a wrong or an expired code: the step stays", () => {
      for (const code of ["code_wrong", "code_expired"] as const) {
        const next = after(
          opened(CODE_STEP),
          { kind: "busy", busy: "confirm_code" },
          refused(code)
        );
        expect(next.screen).toMatchObject({
          at: "step",
          error: `Refused: ${code}.`,
        });
        expect(view(next).codeField).toBe(true);
      }
    });

    test("too many codes ends the step", () => {
      expect(after(opened(CODE_STEP), refused("code_limit")).screen.at).toBe(
        "failed"
      );
    });

    test("a reload on the code's step goes on with what Bench holds", () => {
      const reloaded = after(opened(CODE_STEP, "/token/31"));
      expect(view(reloaded).title).toBe("Enter the code");
      expect(reloaded.sentTo).toBe("l•••@example.com");
    });
  });

  describe("the new passkey", () => {
    const newPasskey = after(
      opened(PASSKEY_STEP),
      { kind: "lost" },
      { kind: "step", step: CODE_STEP },
      { kind: "busy", busy: "confirm_code" },
      { kind: "step", step: NEW_PASSKEY_STEP }
    );

    test("says it waits 7 days", () => {
      const shown = view(newPasskey);
      expect(shown.title).toBe("Create your new passkey");
      expect(shown.text).toEqual([
        "It stays on this device: Face ID, Touch ID or Windows Hello.",
        "It works 7 days from now and then replaces your passkey. Until then your passkey still works, and it can stop the new one.",
      ]);
      expect(shown.primary?.action).toBe("create_recovery");
    });

    test("ends without a session: the date, the mail, and the stop page", () => {
      const done = signInAfter(newPasskey, {
        kind: "requested",
        requested: {
          step: "recovery_requested",
          activatesAt: REPLACEMENT.activatesAt,
        },
      });
      const shown = view(done);
      expect(done.screen.at).toBe("requested");
      expect(shown.title).toBe("New passkey requested");
      expect(plain(shown.text)).toEqual([
        "Your new passkey works from Dec 9, 14:05 and then replaces your passkey. We sent a mail to l•••@example.com. Until then your passkey still works.",
        "If this wasn't you, stop it at bench.markets/passkey/stop.",
      ]);
      expect(shown.text[1]).toEqual({
        before: "If this wasn't you, stop it at ",
        link: { label: "bench.markets/passkey/stop", href: "/passkey/stop" },
        after: ".",
      });
      expect(shown.primary?.action).toBe("home");
      expect(shown.secondary).toEqual([]);
    });

    test("after a reload the mail's address isn't known, and isn't made up", () => {
      const done = after(opened(NEW_PASSKEY_STEP), {
        kind: "requested",
        requested: {
          step: "recovery_requested",
          activatesAt: REPLACEMENT.activatesAt,
        },
      });
      expect(plain(view(done).text)[0]).toBe(
        "Your new passkey works from Dec 9, 14:05 and then replaces your passkey. We sent you a mail about it. Until then your passkey still works."
      );
    });

    test("a device that holds the member's passkey: there is nothing to replace here", () => {
      const next = signInAfter(
        newPasskey,
        refused("prompt_failed", DEVICE_HAS_PASSKEY)
      );
      expect(next.screen).toEqual({
        at: "failed",
        message:
          "This device already holds your passkey, so there is nothing to replace here. Sign in with X again and continue with it.",
        retry: false,
      });
    });

    test("the stop page's address is the site's own", () => {
      const done = after(opened(NEW_PASSKEY_STEP), {
        kind: "requested",
        requested: {
          step: "recovery_requested",
          activatesAt: REPLACEMENT.activatesAt,
        },
      });
      expect(
        plain(view(done, { ...CONTEXT, host: "localhost:3002" }).text)[1]
      ).toBe("If this wasn't you, stop it at localhost:3002/passkey/stop.");
    });
  });
});

describe("signed in", () => {
  const SIGNED_IN = {
    sessionJwt: "eyJ.session.jwt",
    expiresAt: "2026-12-31T00:00:00.000Z",
    replacement: null,
    replaced: false,
  };

  describe("with a passkey that replaced the one before: the pull key follows it (pull-key-follow-up.ts)", () => {
    const signedInNew = () =>
      after(opened(PASSKEY_STEP), {
        kind: "signed_in",
        signedIn: { ...SIGNED_IN, replaced: true },
        returnTo: "/token/31",
      });
    const OFFER =
      "The passkey that approves your pulls is still your old one, so you can't pull with this one.";

    test("the page waits while the pull key is looked at, and says nothing of it before", () => {
      const page = signedInNew();
      expect(page.screen).toMatchObject({
        at: "signed_in",
        replaced: true,
        pullKey: null,
      });
      expect(view(page)).toMatchObject({
        title: "Signing you in…",
        loading: true,
      });
      const checking = signInAfter(page, { kind: "pull_key_checking" });
      expect(view(checking)).toMatchObject({
        title: "Signing you in…",
        loading: true,
      });
    });

    test("offered, it starts only with a press, and Not now goes on without it", () => {
      const offered = signInAfter(
        signInAfter(signedInNew(), { kind: "pull_key_checking" }),
        { kind: "pull_key_offer", text: OFFER }
      );
      const shown = view(offered);
      expect(shown.title).toBe("Your passkey approves no pulls yet");
      expect(shown.text).toEqual([OFFER]);
      expect(shown.loading).toBe(false);
      expect(shown.primary).toEqual({
        action: "start_pull_key",
        label: "Make it approve pulls",
        disabled: false,
      });
      expect(shown.secondary).toEqual([
        { action: "continue", label: "Not now", disabled: false },
      ]);
    });

    test("while it starts nothing can be pressed; refused, it says why and can be pressed again; started, it says when", () => {
      const offered = signInAfter(signedInNew(), {
        kind: "pull_key_offer",
        text: OFFER,
      });
      const starting = signInAfter(offered, { kind: "pull_key_starting" });
      expect(view(starting).primary).toEqual({
        action: "start_pull_key",
        label: "Waiting for your passkey…",
        disabled: true,
      });
      expect(view(starting).secondary[0].disabled).toBe(true);
      const refused = signInAfter(starting, {
        kind: "pull_key_refused",
        message: "Bench couldn't take this change",
      });
      expect(view(refused).error).toBe("Bench couldn't take this change.");
      expect(view(refused).primary?.disabled).toBe(false);
      const started = signInAfter(starting, { kind: "pull_key_started" });
      expect(view(started)).toMatchObject({
        title: "Your passkey approves pulls in 7 days",
        primary: { action: "continue", label: "Continue", disabled: false },
      });
    });

    test("a waiting replacement is still shown first", () => {
      const page = after(opened(PASSKEY_STEP), {
        kind: "signed_in",
        signedIn: { ...SIGNED_IN, replaced: true, replacement: REPLACEMENT },
        returnTo: "/token/31",
      });
      expect(view(page).title).toBe("A new passkey is waiting");
    });

    test("the pull key's events change no other screen", () => {
      const step = after(opened(PASSKEY_STEP));
      for (const event of [
        { kind: "pull_key_checking" },
        { kind: "pull_key_offer", text: OFFER },
        { kind: "pull_key_starting" },
        { kind: "pull_key_started" },
        { kind: "pull_key_refused", message: "no" },
      ] as const)
        expect(signInAfter(step, event)).toBe(step);
      // Before an offer, starting and its refusal change nothing either.
      const plain = signedInNew();
      expect(signInAfter(plain, { kind: "pull_key_starting" })).toBe(plain);
      expect(
        signInAfter(plain, { kind: "pull_key_refused", message: "no" })
      ).toBe(plain);
    });
  });

  test("without a waiting replacement the page goes on at once", () => {
    const page = after(opened(PASSKEY_STEP), {
      kind: "signed_in",
      signedIn: SIGNED_IN,
      returnTo: "/token/31",
    });
    const shown = view(page);
    expect(shown.loading).toBe(true);
    expect(shown.title).toBe("Signing you in…");
    expect(page.returnTo).toBe("/token/31");
  });

  test("a waiting replacement is shown first, with a way to stop it", () => {
    const page = after(opened(PASSKEY_STEP), {
      kind: "signed_in",
      signedIn: { ...SIGNED_IN, replacement: REPLACEMENT },
      returnTo: "/token/31",
    });
    const shown = view(page);
    expect(shown.title).toBe("A new passkey is waiting");
    expect(shown.text).toEqual([
      "A new passkey was requested on Dec 2, 14:05. It will work from Dec 9, 14:05 and replace yours, unless you stop it.",
    ]);
    expect(shown.primary).toEqual({
      action: "stop",
      label: "Stop it",
      disabled: false,
    });
    expect(shown.secondary).toEqual([
      { action: "continue", label: "Continue", disabled: false },
    ]);
  });

  test("the same after a reload", () => {
    const page = after({
      kind: "reopened_signed_in",
      replacement: REPLACEMENT,
      returnTo: "/token/31",
    });
    expect(view(page).title).toBe("A new passkey is waiting");
    expect(page.returnTo).toBe("/token/31");
  });

  test("Stop it stops it right here, signed in: no way to the stop page, whose limits are another's", () => {
    const waiting = after(opened(PASSKEY_STEP), {
      kind: "signed_in",
      signedIn: { ...SIGNED_IN, replacement: REPLACEMENT },
      returnTo: "/token/31",
    });
    // Nothing on the notice leads to the signed-out stop page.
    expect(JSON.stringify(view(waiting))).not.toContain("/passkey/stop");
    // While the passkey's prompt is open, nothing else can be pressed.
    const stopping = signInAfter(waiting, { kind: "stopping" });
    expect(view(stopping).primary).toEqual({
      action: "stop",
      label: "Waiting for your passkey…",
      disabled: true,
    });
    expect(view(stopping).secondary).toEqual([
      { action: "continue", label: "Continue", disabled: true },
    ]);
    // A refusal says why, and the member can try again or go on.
    const refused = signInAfter(stopping, {
      kind: "stop_refused",
      message:
        "The passkey prompt was closed or ran out of time. Nothing was changed.",
    });
    expect(view(refused).error).toBe(
      "The passkey prompt was closed or ran out of time. Nothing was changed."
    );
    expect(view(refused).primary).toEqual({
      action: "stop",
      label: "Stop it",
      disabled: false,
    });
    // Stopped: said so, and on to where the member came from.
    const stopped = signInAfter(signInAfter(refused, { kind: "stopping" }), {
      kind: "stopped",
    });
    const shown = view(stopped);
    expect(shown.title).toBe("Stopped");
    expect(shown.text[0]).toBe(
      "Stopped: the passkey requested on Dec 2, 14:05 won't work."
    );
    expect(shown.primary).toEqual({
      action: "continue",
      label: "Continue",
      disabled: false,
    });
    expect(shown.error).toBeNull();
    expect(stopped.returnTo).toBe("/token/31");
    // A second press after it stopped changes nothing.
    expect(signInAfter(stopped, { kind: "stopping" })).toBe(stopped);
  });

  test("the page's Stop it is Settings' stop, never a link to the stop page", () => {
    // The page itself (app/components/site/sign-in-steps-view.tsx), as it runs: without its comments.
    const page = readFileSync(
      fileURLToPath(
        new URL("../../components/site/sign-in-steps-view.tsx", import.meta.url)
      ),
      "utf8"
    )
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    expect(page).toContain("stopWaitingReplacement(");
    expect(page).toContain("stopOptionsAhead()");
    expect(page).not.toContain("STOP_PAGE_PATH");
    expect(page).not.toContain("/passkey/stop");
  });

  test("dates are the member's local time", () => {
    expect(momentLabel(REPLACEMENT.activatesAt, "UTC")).toBe("Dec 9, 14:05");
    expect(momentLabel(REPLACEMENT.activatesAt, "Europe/Berlin")).toBe(
      "Dec 9, 15:05"
    );
    expect(momentLabel("2026-12-02T00:05:00.000Z", "UTC")).toBe("Dec 2, 00:05");
    expect(momentLabel("not a date", "UTC")).toBe("not a date");
  });

  test("the new code's wait, on its own", () => {
    expect(resendWait("2026-12-02T14:06:00.000Z", NOW, "UTC")).toBe(
      "New code in 42 s"
    );
    expect(
      resendWait("2026-12-02T14:06:00.000Z", NOW + 60_000, "UTC")
    ).toBeNull();
    expect(resendWait("whenever", NOW, "UTC")).toBeNull();
  });
});

describe("when Bench doesn't answer", () => {
  test("before the first step: Try again asks Bench where the step stands", () => {
    const page = after(refused("request_failed", "Bench didn't answer."));
    const shown = view(page);
    expect(page.screen).toEqual({
      at: "failed",
      message: "Bench didn't answer.",
      retry: true,
    });
    expect(shown.primary).toEqual({
      action: "retry",
      label: "Try again",
      disabled: false,
    });
    const retrying = signInAfter(page, { kind: "retrying" });
    expect(view(retrying).loading).toBe(true);
    expect(signInAfter(retrying, opened(CODE_STEP)).screen.at).toBe("step");
  });

  test("on a step: the step stays, to press again", () => {
    const page = after(
      opened(PASSKEY_STEP),
      { kind: "busy", busy: "passkey" },
      refused("request_failed", "Bench didn't answer.")
    );
    expect(page.screen).toMatchObject({
      at: "step",
      busy: null,
      error: "Bench didn't answer.",
    });
  });

  test("a refusal before the first step remembers where the member came from", () => {
    const page = after({
      kind: "refused",
      code: "x_callback",
      message: "The X sign-in was cancelled",
      returnTo: "/token/31",
    });
    expect(page.returnTo).toBe("/token/31");
    expect(view(page).primary?.action).toBe("restart");
  });

  test("presses that don't fit the screen change nothing", () => {
    const failed = after(refused("step_expired"));
    for (const event of [
      { kind: "busy", busy: "passkey" },
      { kind: "lost" },
      { kind: "back" },
    ] as SignInEvent[])
      expect(signInAfter(failed, event)).toEqual(failed);
  });
});

describe("Replace my passkey, from Settings: the same path as a lost passkey's (replace-intent.ts)", () => {
  const replacing = (step: SignInStep = PASSKEY_STEP) =>
    after({ kind: "opened", step, returnTo: "/settings", replace: true });

  test("the passkey's step opens on the replacement, said as one", () => {
    const page = replacing();
    expect(page.screen).toMatchObject({
      at: "step",
      lost: true,
      replacing: true,
    });
    const shown = view(page);
    expect(shown.title).toBe("Replace your passkey");
    expect(shown.primary).toMatchObject({
      action: "send_code",
      label: "Send the code",
    });
    expect(plain(shown.text)[0]).toBe(
      "We'll send an 8-digit code to l•••@example.com. With it you create a new passkey on this device."
    );
    expect(plain(shown.text)[1]).toBe(
      "It works 7 days later and then replaces your passkey: you can't sign in with it before then. Until then your passkey still works, and it can stop the new one."
    );
  });

  test("Back shows the passkey's own step, whose way back to the replacement says so", () => {
    const back = signInAfter(replacing(), { kind: "back" });
    expect(back.screen).toMatchObject({
      at: "step",
      lost: false,
      replacing: true,
    });
    expect(view(back).secondary[0]).toMatchObject({
      action: "lost",
      label: "Replace your passkey",
    });
  });

  test("without a confirmed address it can't start, and says where to confirm one", () => {
    const shown = view(replacing({ ...PASSKEY_STEP, recoveryEmail: null }));
    expect(shown.title).toBe("Replace your passkey");
    expect(plain(shown.text)[0]).toBe(
      "Your account has no confirmed email address Bench can send a code to, so your passkey can't be replaced. Confirm your address in Settings, under Email, while you can still sign in."
    );
  });

  test("the code's step keeps it, and any other step opens as usual", () => {
    const page = signInAfter(replacing(), { kind: "step", step: CODE_STEP });
    expect(page.screen).toMatchObject({ at: "step", replacing: true });
    for (const step of [CREATE_STEP, CODE_STEP, NEW_PASSKEY_STEP])
      expect(replacing(step).screen).toMatchObject({ lost: false });
    // A sign-in without the note opens on the passkey as ever.
    expect(after(opened(PASSKEY_STEP)).screen).toMatchObject({
      lost: false,
      replacing: false,
    });
  });

  test("a new address's refusal leaves the member on the step, with Bench's sentence", () => {
    const page = signInAfter(replacing(), refused("address_new"));
    expect(page.screen).toMatchObject({
      at: "step",
      lost: true,
      error: "Refused: address_new.",
    });
    expect(refusalOutcome("address_new")).toBe("stay");
    expect(refusalOutcome("bot_check")).toBe("restart");
  });
});
