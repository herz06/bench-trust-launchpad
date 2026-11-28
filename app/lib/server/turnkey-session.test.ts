/**
 * The browser's signing session: what Bench asks Turnkey for, and every check
 * on the token Turnkey returns (signature, organization, key, profile,
 * expiry): only Bench's signing-only kind, for 30 days at most (the second
 * review's H-12 and H-09).
 */
import { describe, expect, spyOn, test } from "bun:test";
import "./test-env";
import {
  createBrowserSession,
  createProfileCheck,
  EXPIRY_SKEW_MS,
  PROFILE_RECHECK_MS,
  SessionProfileError,
  SessionTokenError,
  verifyBrowserSession,
  type ProfileCheck,
} from "./turnkey-session";
import { FAKE_SESSION_PROFILE_ID, serverEnv } from "./env";
import {
  SESSION_PROFILE_NAME,
  SESSION_PROFILE_SCOPE,
  SESSION_PROFILE_SECONDS,
  type ListedSessionProfile,
} from "./session-profile";
import type { TurnkeyServer } from "./turnkey-server";

const organizationId = "sub-org-1";
const publicKey = `03${"cd".repeat(32)}`;
const now = 1_800_000_000_000;
const THIRTY_DAYS_MS = SESSION_PROFILE_SECONDS * 1000;

function token(claims: Record<string, unknown>) {
  const part = (value: object) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${part({ alg: "ES256" })}.${part(claims)}.signature`;
}

/** A token as Turnkey makes it under Bench's profile (its claims as read on a real organization, 2026-11-26). */
const goodClaims = {
  exp: now / 1000 + 3600,
  public_key: publicKey,
  session_type: SESSION_PROFILE_NAME,
  scope: SESSION_PROFILE_SCOPE,
  session_profile_id: FAKE_SESSION_PROFILE_ID,
  user_id: "user-1",
  organization_id: organizationId,
};

const expected = {
  organizationId,
  publicKey,
  sessionProfileId: FAKE_SESSION_PROFILE_ID,
};

const trusting = { verifySessionSignature: async () => true };

/** Whether `verifyBrowserSession` refuses a token with these claims. */
async function refused(
  claims: Record<string, unknown>,
  against: typeof expected = expected
): Promise<boolean> {
  return verifyBrowserSession(trusting, token(claims), against, now).then(
    () => false,
    (reason: unknown) => reason instanceof SessionTokenError
  );
}

/** Bench's profile as Turnkey's `getSessionProfiles` lists it, under the test settings' id. */
const benchsProfile: ListedSessionProfile = {
  sessionProfileId: FAKE_SESSION_PROFILE_ID,
  sessionProfileName: SESSION_PROFILE_NAME,
  scope: SESSION_PROFILE_SCOPE,
  expirationSeconds: String(SESSION_PROFILE_SECONDS),
};

/**
 * A Turnkey that answers every login with a token of these claims, and
 * notes the logins it was asked for. Its parent organization lists Bench's
 * profile.
 */
function turnkeyAnswering(claims: Record<string, unknown>) {
  const calls: unknown[] = [];
  const turnkey = {
    ...trusting,
    api: {
      getSessionProfiles: async () => ({ sessionProfiles: [benchsProfile] }),
      oauthLogin: async (input: unknown) => {
        calls.push(input);
        return { session: token(claims) };
      },
    },
  } as unknown as TurnkeyServer;
  return { turnkey, calls };
}

const login = {
  organizationId,
  oidcToken: "oidc",
  publicKey,
  expiresAt: new Date(now + 3600 * 1000),
};

describe("the browser's Turnkey session", () => {
  test("Bench asks for the member's sub-organization, the browser's key, until the session's end, one device, under its profile", async () => {
    const { turnkey, calls } = turnkeyAnswering(goodClaims);
    const result = await createBrowserSession(turnkey, login, now);
    expect(calls).toEqual([
      {
        organizationId,
        oidcToken: "oidc",
        publicKey,
        expirationSeconds: "3600",
        invalidateExisting: true,
        // Signing only (decided 2026-11-25): the test settings name the fake's profile.
        sessionProfileId: FAKE_SESSION_PROFILE_ID,
      },
    ]);
    expect(result.expiresAt).toEqual(new Date(goodClaims.exp * 1000));
  });

  test("never more than the profile's 30 days: asked for so, and the end Turnkey answers is held to them", async () => {
    // Turnkey's clock a minute ahead of this server's: the token's end lies past 30 days.
    const { turnkey, calls } = turnkeyAnswering({
      ...goodClaims,
      exp: (now + THIRTY_DAYS_MS + 60_000) / 1000,
    });
    const result = await createBrowserSession(
      turnkey,
      { ...login, expiresAt: new Date(now + 2 * THIRTY_DAYS_MS) },
      now
    );
    expect((calls[0] as { expirationSeconds: string }).expirationSeconds).toBe(
      String(SESSION_PROFILE_SECONDS)
    );
    // The Bench session gets the same end: 30 days, not a minute more.
    expect(result.expiresAt).toEqual(new Date(now + THIRTY_DAYS_MS));
  });

  test("without Bench's profile, Turnkey isn't asked at all: such a session could export the key", async () => {
    const { turnkey, calls } = turnkeyAnswering(goodClaims);
    const error = await createBrowserSession(turnkey, login, now, "").then(
      () => null,
      (reason: unknown) => reason
    );
    expect(error).toBeInstanceOf(SessionTokenError);
    expect(calls).toEqual([]);
  });

  test("only Bench's signing-only kind passes: by the profile's id, its name and its scope", async () => {
    expect(await refused(goodClaims)).toBe(false);
    for (const claims of [
      // A read-write session (a login without the profile), as phase 1 made them.
      {
        ...goodClaims,
        session_type: "SESSION_TYPE_READ_WRITE",
        session_profile_id: undefined,
        scope: undefined,
      },
      { ...goodClaims, session_profile_id: "another-profile" },
      { ...goodClaims, session_profile_id: undefined },
      // The right id naming a weaker profile: one made from an older checkout.
      { ...goodClaims, session_type: "bench-signing" },
      { ...goodClaims, session_type: "SESSION_TYPE_READ_ONLY" },
      { ...goodClaims, scope: "activity.kind == 'SIGN_TRANSACTION'" },
      { ...goodClaims, scope: `${SESSION_PROFILE_SCOPE} ` },
      { ...goodClaims, scope: undefined },
    ])
      expect(await refused(claims)).toBe(true);
    // No profile expected is no profile at all: refused too.
    expect(
      await refused(goodClaims, { ...expected, sessionProfileId: "" })
    ).toBe(true);
  });

  test("a token that lasts longer than 30 days is refused; one a little past them, by Turnkey's clock, passes", async () => {
    const endingAt = (ms: number) => ({ ...goodClaims, exp: ms / 1000 });
    expect(await refused(endingAt(now + THIRTY_DAYS_MS))).toBe(false);
    expect(await refused(endingAt(now + THIRTY_DAYS_MS + EXPIRY_SKEW_MS))).toBe(
      false
    );
    expect(
      await refused(endingAt(now + THIRTY_DAYS_MS + EXPIRY_SKEW_MS + 1000))
    ).toBe(true);
    // Ten years, as long as a key a read-write session made can last.
    expect(await refused(endingAt(now + 10 * 365 * 24 * 60 * 60 * 1000))).toBe(
      true
    );
  });

  test("the token's signature, organization, key and expiry must all check out", async () => {
    await expect(
      verifyBrowserSession(trusting, token(goodClaims), expected, now)
    ).resolves.toMatchObject({ organization_id: organizationId });

    const refusals: [
      string,
      Pick<TurnkeyServer, "verifySessionSignature">,
      string,
    ][] = [
      [
        "bad signature",
        { verifySessionSignature: async () => false },
        token(goodClaims),
      ],
      [
        "verifier throws",
        {
          verifySessionSignature: async () => {
            throw new Error("x");
          },
        },
        token(goodClaims),
      ],
      [
        "other organization",
        trusting,
        token({ ...goodClaims, organization_id: "other" }),
      ],
      [
        "other key",
        trusting,
        token({ ...goodClaims, public_key: `02${"cd".repeat(32)}` }),
      ],
      ["expired", trusting, token({ ...goodClaims, exp: now / 1000 })],
      ["unreadable", trusting, "not-a-token"],
    ];
    for (const [name, verifier, candidate] of refusals) {
      const error = await verifyBrowserSession(
        verifier,
        candidate,
        expected,
        now
      ).then(
        () => null,
        (reason: unknown) => reason
      );
      expect({ name, refused: error instanceof SessionTokenError }).toEqual({
        name,
        refused: true,
      });
    }
  });
});

describe("Bench's profile, checked before any login (the passkey review's finding 9)", () => {
  const PARENT = "parent-organization";

  /**
   * A Turnkey whose parent organization lists profiles as `listing` says
   * (or fails to), and that notes what it was asked, in order.
   */
  function organization(
    listing: () => Promise<{ sessionProfiles: ListedSessionProfile[] }>
  ) {
    const asked: string[] = [];
    const turnkey = {
      ...trusting,
      api: {
        getSessionProfiles: async (input: { organizationId: string }) => {
          asked.push(`profiles of ${input.organizationId}`);
          return listing();
        },
        oauthLogin: async () => {
          asked.push("login");
          return { session: token(goodClaims) };
        },
      },
    } as unknown as TurnkeyServer;
    return { turnkey, asked };
  }
  const listing =
    (...profiles: ListedSessionProfile[]) =>
    async () => ({
      sessionProfiles: profiles,
    });

  /** A sign-in's session at `at`, through `check`. */
  const signIn = (turnkey: TurnkeyServer, check: ProfileCheck, at = now) =>
    createBrowserSession(
      turnkey,
      { ...login, expiresAt: new Date(at + 3600 * 1000) },
      at,
      FAKE_SESSION_PROFILE_ID,
      { organizationId: PARENT, check }
    );
  /** What a call ended in: "session", the refusal of the profile, or anything else's text. */
  const outcome = (call: Promise<unknown>) =>
    call.then(
      () => "session",
      (error: unknown) =>
        error instanceof SessionProfileError ? "refused" : String(error)
    );
  /** What the check logs while `run` runs, in place of the console. */
  async function logged(run: () => Promise<void>): Promise<string[]> {
    const lines: string[] = [];
    const spy = spyOn(console, "error").mockImplementation(
      (...line: unknown[]) => {
        lines.push(line.join(" "));
      }
    );
    try {
      await run();
    } finally {
      spy.mockRestore();
    }
    return lines;
  }

  test("the profile is read in the parent organization before the first login; a pass is kept, and later sign-ins don't ask again", async () => {
    const { turnkey, asked } = organization(listing(benchsProfile));
    const check = createProfileCheck();
    expect(await outcome(signIn(turnkey, check))).toBe("session");
    expect(await outcome(signIn(turnkey, check, now + 60_000))).toBe("session");
    expect(asked).toEqual([`profiles of ${PARENT}`, "login", "login"]);
  });

  test("a profile that isn't Bench's refuses every sign-in, and no login is sent", async () => {
    for (const profiles of [
      // A weaker scope, an older name, other days or none: under Bench's id.
      [{ ...benchsProfile, scope: "activity.kind == 'SIGN_TRANSACTION'" }],
      [{ ...benchsProfile, sessionProfileName: "bench-signing" }],
      [{ ...benchsProfile, expirationSeconds: "31536000" }],
      [{ ...benchsProfile, expirationSeconds: undefined }],
      // Bench's profile under another id, or none at all.
      [{ ...benchsProfile, sessionProfileId: "another-profile" }],
      [],
    ]) {
      const { turnkey, asked } = organization(listing(...profiles));
      const check = createProfileCheck();
      const lines = await logged(async () => {
        expect(await outcome(signIn(turnkey, check))).toBe("refused");
        expect(await outcome(signIn(turnkey, check, now + 1_000))).toBe(
          "refused"
        );
      });
      expect(asked).toEqual([`profiles of ${PARENT}`]);
      // Said once, with what differs.
      expect(lines).toHaveLength(1);
      expect(lines[0]).toStartWith(
        "[turnkey] sign-ins refused: TURNKEY_SESSION_PROFILE_ID isn't Bench's profile: "
      );
    }
  });

  test("a profile that can't be read refuses too, and Turnkey isn't asked again for 30 seconds; then it is", async () => {
    let answers = false;
    const { turnkey, asked } = organization(async () => {
      if (!answers)
        throw new Error(`organization ${PARENT} is busy, request 7f3a`);
      return { sessionProfiles: [benchsProfile] };
    });
    const check = createProfileCheck();
    const lines = await logged(async () => {
      expect(await outcome(signIn(turnkey, check))).toBe("refused");
      answers = true;
      expect(
        await outcome(signIn(turnkey, check, now + PROFILE_RECHECK_MS - 1))
      ).toBe("refused");
    });
    expect(asked).toEqual([`profiles of ${PARENT}`]);
    // The kind of failure only: Turnkey's words could name the organization.
    expect(lines).toEqual([
      "[turnkey] sign-ins refused: the session profile couldn't be read: Error",
    ]);
    expect(
      await outcome(signIn(turnkey, check, now + PROFILE_RECHECK_MS))
    ).toBe("session");
    expect(asked).toEqual([
      `profiles of ${PARENT}`,
      `profiles of ${PARENT}`,
      "login",
    ]);
  });

  test("sign-ins that come while it is read wait for that one read", async () => {
    let answer = () => {};
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const { turnkey, asked } = organization(async () => {
      await answered;
      return { sessionProfiles: [benchsProfile] };
    });
    const check = createProfileCheck();
    const both = Promise.all([
      outcome(signIn(turnkey, check)),
      outcome(signIn(turnkey, check)),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(asked).toEqual([`profiles of ${PARENT}`]);
    answer();
    expect(await both).toEqual(["session", "session"]);
    expect(asked).toEqual([`profiles of ${PARENT}`, "login", "login"]);
  });

  test("a clock that went back since a failed read asks again, rather than wait", async () => {
    const { turnkey, asked } = organization(async () => {
      throw new Error("unavailable");
    });
    const check = createProfileCheck();
    await logged(async () => {
      expect(await outcome(signIn(turnkey, check))).toBe("refused");
      expect(await outcome(signIn(turnkey, check, now - 5_000))).toBe(
        "refused"
      );
    });
    expect(asked).toEqual([`profiles of ${PARENT}`, `profiles of ${PARENT}`]);
  });

  test("by default a sign-in goes through this server's check, in the parent organization the settings name", async () => {
    // An id the parent organization doesn't list: refused, with no login.
    const { turnkey, asked } = organization(listing(benchsProfile));
    const lines = await logged(async () => {
      expect(
        await outcome(
          createBrowserSession(turnkey, login, now, "an-unlisted-profile")
        )
      ).toBe("refused");
    });
    expect(asked).toEqual([`profiles of ${serverEnv.TURNKEY_ORGANIZATION_ID}`]);
    expect(lines).toEqual([
      "[turnkey] sign-ins refused: TURNKEY_SESSION_PROFILE_ID isn't Bench's profile: no profile with that id in the organization",
    ]);
  });
});
