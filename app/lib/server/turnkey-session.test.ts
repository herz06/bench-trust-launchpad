/**
 * The browser's signing session: what Bench asks Turnkey for, and every check
 * on the token Turnkey returns (signature, organization, key, type, expiry).
 */
import { describe, expect, test } from "bun:test";
import "./test-env";
import {
  createBrowserSession,
  READ_WRITE_SESSION,
  SessionTokenError,
  verifyBrowserSession,
} from "./turnkey-session";
import { FAKE_SESSION_PROFILE_ID } from "./env";
import type { TurnkeyServer } from "./turnkey-server";

const organizationId = "sub-org-1";
const publicKey = `03${"cd".repeat(32)}`;
const now = 1_800_000_000_000;

function token(claims: Record<string, unknown>) {
  const part = (value: object) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${part({ alg: "ES256" })}.${part(claims)}.signature`;
}

const goodClaims = {
  exp: now / 1000 + 3600,
  public_key: publicKey,
  session_type: READ_WRITE_SESSION,
  user_id: "user-1",
  organization_id: organizationId,
};

const trusting = { verifySessionSignature: async () => true };

describe("the browser's Turnkey session", () => {
  test("Bench asks for the member's sub-organization, the browser's key, until the session's end, one device", async () => {
    const calls: unknown[] = [];
    const turnkey = {
      ...trusting,
      api: {
        oauthLogin: async (input: unknown) => {
          calls.push(input);
          return {
            session: token({
              ...goodClaims,
              session_type: "bench-signing-v3",
              session_profile_id: FAKE_SESSION_PROFILE_ID,
            }),
          };
        },
      },
    } as unknown as TurnkeyServer;
    const result = await createBrowserSession(
      turnkey,
      {
        organizationId,
        oidcToken: "oidc",
        publicKey,
        expiresAt: new Date(now + 3600 * 1000),
      },
      now
    );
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

  test("a session that isn't limited to signing, or is under another profile, is refused", async () => {
    const expected = {
      organizationId,
      publicKey,
      sessionProfileId: FAKE_SESSION_PROFILE_ID,
    };
    for (const claims of [
      goodClaims,
      { ...goodClaims, session_profile_id: "another-profile" },
    ]) {
      await expect(
        verifyBrowserSession(trusting, token(claims), expected, now)
      ).rejects.toThrow(SessionTokenError);
    }
    await verifyBrowserSession(
      trusting,
      token({ ...goodClaims, session_profile_id: FAKE_SESSION_PROFILE_ID }),
      expected,
      now
    );
  });

  test("the token's signature, organization, key, type and expiry must all check out", async () => {
    const expected = { organizationId, publicKey };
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
      [
        "read-only",
        trusting,
        token({ ...goodClaims, session_type: "SESSION_TYPE_READ_ONLY" }),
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
