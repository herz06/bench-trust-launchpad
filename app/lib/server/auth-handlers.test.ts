/** The sign-in routes' logic: same-origin only, input checked, both sessions end together, nothing leaks. */
import { describe, expect, test } from "bun:test";
import "./test-env";
import {
  handleLogout,
  handleMe,
  handleXSignIn,
  type SignInDependencies,
} from "./auth-handlers";
import { WalletMismatchError } from "./turnkey-wallet";

const ORIGIN = "http://localhost:3002";
const sameOrigin = (request: Request) =>
  request.headers.get("origin") === ORIGIN;

const validBody = {
  code: "authorization-code",
  codeVerifier: "v".repeat(43),
  publicKey: `02${"ab".repeat(32)}`,
};

function post(body: unknown, origin = ORIGIN) {
  return new Request(`${ORIGIN}/api/auth/x`, {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function deps(overrides: Partial<SignInDependencies> = {}) {
  const calls = { signIn: [] as unknown[], sessions: [] as unknown[] };
  const expiresAt = new Date("2026-12-09T12:00:00Z");
  const value: SignInDependencies = {
    sameOrigin,
    configured: true,
    signIn: async (input) => {
      calls.signIn.push(input);
      return { userId: "user-1", sessionJwt: "turnkey.session.jwt", expiresAt };
    },
    createSession: async (userId, at) => {
      calls.sessions.push({ userId, expiresAt: at });
    },
    ...overrides,
  };
  return { value, calls, expiresAt };
}

describe("POST /api/auth/x", () => {
  test("a sign-in gives the browser Turnkey's token and a Bench session ending at the same time", async () => {
    const { value, calls, expiresAt } = deps();
    const response = await handleXSignIn(post(validBody), value);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      sessionJwt: "turnkey.session.jwt",
      expiresAt: expiresAt.toISOString(),
    });
    expect(calls.signIn).toEqual([validBody]);
    expect(calls.sessions).toEqual([{ userId: "user-1", expiresAt }]);
  });

  test("refused: another site, no configuration, a malformed key or verifier", async () => {
    const { value, calls } = deps();
    expect(
      (await handleXSignIn(post(validBody, "https://evil.example"), value))
        .status
    ).toBe(403);
    expect(
      (await handleXSignIn(post(validBody), { ...value, configured: false }))
        .status
    ).toBe(503);
    for (const body of [
      { ...validBody, publicKey: `04${"ab".repeat(64)}` },
      { ...validBody, publicKey: `02${"AB".repeat(32)}` },
      { ...validBody, codeVerifier: "short" },
      { ...validBody, code: "" },
      null,
    ]) {
      expect((await handleXSignIn(post(body), value)).status).toBe(400);
    }
    expect(calls.signIn).toHaveLength(0);
    expect(calls.sessions).toHaveLength(0);
  });

  test("a wallet mismatch or any failure leaves no session and says nothing specific", async () => {
    const mismatch = deps({
      signIn: async () => {
        throw new WalletMismatchError(
          "The Turnkey wallet isn't the member's saved wallet"
        );
      },
    });
    const refused = await handleXSignIn(post(validBody), mismatch.value);
    expect(refused.status).toBe(409);
    expect(JSON.stringify(await refused.json())).not.toContain("saved wallet");

    const failing = deps({
      signIn: async () => {
        throw new Error("secret detail: wallet So1Address");
      },
    });
    const failed = await handleXSignIn(post(validBody), failing.value);
    expect(failed.status).toBe(400);
    expect(JSON.stringify(await failed.json())).not.toContain("So1Address");
    expect(mismatch.calls.sessions).toHaveLength(0);
    expect(failing.calls.sessions).toHaveLength(0);
  });
});

describe("POST /api/auth/logout and GET /api/me", () => {
  test("logout: same origin only", async () => {
    let destroyed = 0;
    const logoutDeps = {
      sameOrigin,
      destroySession: async () => {
        destroyed += 1;
      },
    };
    expect(
      (await handleLogout(post({}, "https://evil.example"), logoutDeps)).status
    ).toBe(403);
    expect(destroyed).toBe(0);
    expect((await handleLogout(post({}), logoutDeps)).status).toBe(200);
    expect(destroyed).toBe(1);
  });

  test("me: the member's own handle and wallet, never cached; signed out is 401", async () => {
    const signedOut = await handleMe({
      sessionUser: async () => null,
      memberWallet: async () => "So1Address",
      isNetworkMember: async () => true,
      acceptedTerms: async () => true,
    });
    expect(signedOut.status).toBe(401);
    expect(signedOut.headers.get("cache-control")).toBe("private, no-store");

    const me = await handleMe({
      sessionUser: async () => ({
        id: "user-1",
        xUserId: "x-1",
        xHandle: "lena_x",
        xName: "Lena on X",
        xAvatarUrl: "https://pbs.twimg.com/profile_images/1/lena_normal.jpg",
        benchHandle: "lena",
        name: null,
        tokenNumber: 7,
        onboardedAt: new Date("2026-11-01T00:00:00Z"),
        profilePublishedAt: null,
      }),
      memberWallet: async (userId) =>
        userId === "user-1" ? "So1Address" : null,
      isNetworkMember: async (member) => member.xUserId === "x-1",
      acceptedTerms: async (userId) => userId === "user-1",
    });
    expect(me.status).toBe(200);
    expect(me.headers.get("cache-control")).toBe("private, no-store");
    // The two fields the dev pages read stay what they were (the whole
    // answer: me.test.ts).
    expect(await me.json()).toMatchObject({
      handle: "lena",
      wallet: "So1Address",
    });
  });
});
