/** The browser's half of "Sign in with X": pending login, X authorize URL, and the callback check. */
import { describe, expect, test } from "bun:test";
import {
  authorizeUrl,
  checkCallback,
  newPendingLogin,
  parsePendingLogin,
  PENDING_LOGIN_TTL_MS,
  pkceChallenge,
  X_SCOPES,
  type AuthConfig,
} from "./pending-login";

const publicKey = `02${"ab".repeat(32)}`;
const config: AuthConfig = {
  turnkeyApiUrl: "https://api.turnkey.com",
  organizationId: "org",
  xClientId: "client-id",
  xAuthorizeUrl: "https://x.com/i/oauth2/authorize",
  redirectUri: "http://localhost:3002/auth/turnkey/callback",
};

describe("pending X sign-in", () => {
  test("PKCE S256 as RFC 7636 computes it", async () => {
    expect(
      await pkceChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")
    ).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });

  test("X is asked for read access alone, never a refresh token (H-07)", () => {
    expect(X_SCOPES).toBe("users.read tweet.read");
    expect(X_SCOPES.split(" ")).not.toContain("offline.access");
  });

  test("the X authorize URL carries the client, callback, scopes, state and challenge", async () => {
    const pending = newPendingLogin(publicKey, "/dev/pull-keys");
    const url = new URL(await authorizeUrl(config, pending));
    expect(url.origin + url.pathname).toBe(config.xAuthorizeUrl);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      response_type: "code",
      client_id: config.xClientId,
      redirect_uri: config.redirectUri,
      scope: X_SCOPES,
      state: pending.state,
      code_challenge: await pkceChallenge(pending.codeVerifier),
      code_challenge_method: "S256",
    });
    // The verifier and the session key stay in the browser.
    expect(url.toString()).not.toContain(pending.codeVerifier);
    expect(url.toString()).not.toContain(publicKey);
  });

  test("only same-origin return paths, and only for 10 minutes", () => {
    const now = 1_700_000_000_000;
    for (const unsafe of [
      "https://evil.example",
      "//evil.example",
      "/\\evil",
    ]) {
      expect(newPendingLogin(publicKey, unsafe, now).returnTo).toBe("/");
    }
    const pending = newPendingLogin(publicKey, "/dev/pull-keys", now);
    const raw = JSON.stringify(pending);
    expect(parsePendingLogin(raw, now + 1000)).toEqual(pending);
    expect(parsePendingLogin(raw, now + PENDING_LOGIN_TTL_MS)).toBeNull();
    expect(parsePendingLogin("not json", now)).toBeNull();
    expect(
      parsePendingLogin(JSON.stringify({ ...pending, publicKey: "04ab" }), now)
    ).toBeNull();
    expect(() => newPendingLogin("04" + "ab".repeat(64), "/", now)).toThrow();
  });

  test("the callback must carry this sign-in's state and a code", () => {
    const pending = newPendingLogin(publicKey, "/");
    const params = (values: Record<string, string>) =>
      new URLSearchParams(values);
    expect(
      checkCallback(pending, params({ code: "abc", state: pending.state }))
    ).toEqual({
      ok: true,
      code: "abc",
    });
    expect(
      checkCallback(pending, params({ code: "abc", state: "other" })).ok
    ).toBe(false);
    expect(checkCallback(pending, params({ state: pending.state })).ok).toBe(
      false
    );
    expect(
      checkCallback(null, params({ code: "abc", state: pending.state })).ok
    ).toBe(false);
    expect(
      checkCallback(
        pending,
        params({ error: "access_denied", state: pending.state })
      )
    ).toEqual({ ok: false, reason: "The X sign-in was cancelled" });
  });
});
