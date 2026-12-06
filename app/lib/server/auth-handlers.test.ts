/** The sign-out and me routes' logic: same-origin only, nothing leaks. The sign-in's routes are tested in passkey-handlers.test.ts. */
import { describe, expect, test } from "bun:test";
import "./test-env";
import { handleLogout, handleMe } from "./auth-handlers";

const ORIGIN = "http://localhost:3002";
const sameOrigin = (request: Request) =>
  request.headers.get("origin") === ORIGIN;

function post(body: unknown, origin = ORIGIN) {
  return new Request(`${ORIGIN}/api/auth/x`, {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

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
      isFounder: () => true,
      acceptedTerms: async () => true,
      emailToConfirm: async () => false,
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
      isFounder: () => false,
      acceptedTerms: async (userId) => userId === "user-1",
      emailToConfirm: async () => false,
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
