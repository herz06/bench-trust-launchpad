/**
 * The browser's signing session: what Bench asks Turnkey for, and every check
 * on the token Turnkey returns (signature, organization, key, profile,
 * expiry): only Bench's signing-only kind, for 30 days at most (the second
 * review's H-12 and H-09).
 */
import { describe, expect, test } from "bun:test";
import "./test-env";
import {
  createBrowserSession,
  EXPIRY_SKEW_MS,
  SessionTokenError,
  verifyBrowserSession,
} from "./turnkey-session";
import { FAKE_SESSION_PROFILE_ID } from "./env";
import {
  SESSION_PROFILE_NAME,
  SESSION_PROFILE_SCOPE,
  SESSION_PROFILE_SECONDS,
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

/** A Turnkey that answers every login with a token of these claims, and notes what it was asked. */
function turnkeyAnswering(claims: Record<string, unknown>) {
  const calls: unknown[] = [];
  const turnkey = {
    ...trusting,
    api: {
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
