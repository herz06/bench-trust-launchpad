import { describe, expect, test } from "bun:test";
import "./test-env";
import { readFileSync } from "node:fs";
import path from "node:path";
import { meDependencies, mePayloadOf, readMe, type MeUser } from "./me";
import { isFounder } from "./network";
import { TEST_FOUNDER_X_USER_ID } from "./test-env";

/** A member's row as the session gives it: the fields `me.ts` reads, and more. */
const row = {
  id: "0b5e1c1e-0000-4000-8000-000000000001",
  xUserId: "x-1",
  xHandle: "lena_x",
  xName: "Lena on X",
  xAvatarUrl: "https://pbs.twimg.com/profile_images/1/lena_normal.jpg",
  benchHandle: "lena",
  name: "Lena",
  tokenNumber: 7,
  onboardedAt: new Date("2026-11-01T00:00:00Z"),
  profilePublishedAt: null,
  // What a real row carries besides, and what must never leave the server.
  email: "lena@example.com",
  pendingEmail: "new@example.com",
  emailCodeHash: "hash-of-a-code",
  walletCiphertext: "v1.iv.tag.body",
  walletLookupHash: "lookup-hash",
};

describe("what a member's browser is told about them", () => {
  test("exactly these fields, whatever else the row holds", () => {
    const payload = mePayloadOf(row, {
      wallet: "So1Address",
      network: true,
      founder: false,
      terms: true,
      emailToConfirm: false,
    });
    expect(payload).toEqual({
      handle: "lena",
      wallet: "So1Address",
      xHandle: "lena_x",
      benchHandle: "lena",
      name: "Lena",
      avatarUrl: "https://pbs.twimg.com/profile_images/1/lena_normal.jpg",
      tokenNumber: 7,
      network: true,
      founder: false,
      onboarded: true,
      terms: true,
      emailToConfirm: false,
      published: false,
    });
    const sent = JSON.stringify(payload);
    for (const secret of [
      row.id,
      row.xUserId,
      row.email,
      row.pendingEmail,
      row.emailCodeHash,
      row.walletCiphertext,
      row.walletLookupHash,
    ])
      expect(sent).not.toContain(secret);
  });

  test("a published profile is said to be published, and when it was is not sent", () => {
    const at = new Date("2026-11-12T09:30:15.123Z");
    const payload = mePayloadOf(
      { ...row, profilePublishedAt: at },
      {
        wallet: "So1Address",
        network: true,
        founder: false,
        terms: true,
        emailToConfirm: false,
      }
    );
    expect(payload.published).toBe(true);
    // Every other field is as it was for the private profile.
    expect({ ...payload, published: false }).toEqual(
      mePayloadOf(row, {
        wallet: "So1Address",
        network: true,
        founder: false,
        terms: true,
        emailToConfirm: false,
      })
    );
    const sent = JSON.stringify(payload);
    for (const time of [
      at.toISOString(),
      String(at.getTime()),
      String(Math.floor(at.getTime() / 1000)),
      "2026-11-12",
    ])
      expect(sent).not.toContain(time);
  });

  test("a profile is private until it is published, whatever else is true of the member", () => {
    for (const extras of [
      {
        wallet: null,
        network: false,
        founder: false,
        terms: false,
        emailToConfirm: false,
      },
      {
        wallet: "So1Address",
        network: true,
        founder: true,
        terms: true,
        emailToConfirm: false,
      },
    ])
      expect(mePayloadOf({ ...row, onboardedAt: null }, extras).published).toBe(
        false
      );
  });

  test("before a Bench handle and a name are chosen, X's stand in", () => {
    const fresh: MeUser = {
      ...row,
      benchHandle: null,
      name: null,
      onboardedAt: null,
    };
    expect(
      mePayloadOf(fresh, {
        wallet: null,
        network: false,
        founder: false,
        terms: false,
        emailToConfirm: false,
      })
    ).toMatchObject({
      handle: "lena_x",
      benchHandle: null,
      name: "Lena on X",
      wallet: null,
      network: false,
      founder: false,
      onboarded: false,
      terms: false,
      emailToConfirm: false,
    });
  });

  test("nobody signed in: null, and nothing else is asked", async () => {
    let asked = 0;
    const me = await readMe({
      sessionUser: async () => null,
      memberWallet: async () => {
        asked += 1;
        return "So1Address";
      },
      isNetworkMember: async () => {
        asked += 1;
        return true;
      },
      isFounder: () => {
        asked += 1;
        return true;
      },
      acceptedTerms: async () => {
        asked += 1;
        return true;
      },
      emailToConfirm: async () => false,
    });
    expect(me).toBeNull();
    expect(asked).toBe(0);
  });

  test("the wallet, the network and the terms are asked for this member only", async () => {
    const me = await readMe({
      sessionUser: async () => row,
      memberWallet: async (userId) =>
        userId === row.id ? "So1Address" : "SomeoneElses",
      isNetworkMember: async (member) => member.xUserId === row.xUserId,
      isFounder: (xUserId) => xUserId === row.xUserId,
      acceptedTerms: async (userId) => userId === row.id,
      emailToConfirm: async () => false,
    });
    expect(me).toMatchObject({
      wallet: "So1Address",
      network: true,
      founder: true,
      terms: true,
      emailToConfirm: false,
    });
  });

  test("a member who hasn't accepted the terms as they stand is told so, whatever else is true of them", async () => {
    const me = await readMe({
      sessionUser: async () => row,
      memberWallet: async () => "So1Address",
      isNetworkMember: async () => true,
      isFounder: () => false,
      acceptedTerms: async () => false,
      emailToConfirm: async () => false,
    });
    expect(me).toMatchObject({ onboarded: true, network: true, terms: false });
  });

  test("whether the profile is published is read from the session's own row, and nothing more is asked for it", async () => {
    const asked: string[] = [];
    const deps = (profilePublishedAt: Date | null) => ({
      sessionUser: async () => ({ ...row, profilePublishedAt }),
      memberWallet: async (userId: string) => {
        asked.push(`wallet ${userId}`);
        return "So1Address";
      },
      isNetworkMember: async (member: { xUserId: string }) => {
        asked.push(`network ${member.xUserId}`);
        return true;
      },
      isFounder: () => false,
      acceptedTerms: async (userId: string) => {
        asked.push(`terms ${userId}`);
        return true;
      },
      emailToConfirm: async () => false,
    });
    expect(await readMe(deps(new Date("2026-11-12T00:00:00Z")))).toMatchObject({
      published: true,
    });
    expect(await readMe(deps(null))).toMatchObject({ published: false });
    // The same three questions for each, as before there was a `published`.
    expect(asked.sort()).toEqual(
      [
        `network ${row.xUserId}`,
        `network ${row.xUserId}`,
        `terms ${row.id}`,
        `terms ${row.id}`,
        `wallet ${row.id}`,
        `wallet ${row.id}`,
      ].sort()
    );
  });

  test("a founder is told so, by the server's list of X account ids; the id itself is never sent", async () => {
    // The server's own check (network.ts), with the test server's founder.
    const deps = (user: MeUser) => ({
      sessionUser: async () => user,
      memberWallet: async () => "So1Address",
      isNetworkMember: async () => true,
      isFounder: (xUserId: string) => isFounder(xUserId),
      acceptedTerms: async () => true,
      emailToConfirm: async () => false,
    });
    const founder = await readMe(
      deps({ ...row, xUserId: TEST_FOUNDER_X_USER_ID })
    );
    expect(founder?.founder).toBe(true);
    expect(JSON.stringify(founder)).not.toContain(TEST_FOUNDER_X_USER_ID);
    // In the network, as every founder is, but not on the list: no founder.
    expect((await readMe(deps(row)))?.founder).toBe(false);
  });

  test("the server's own wiring: whether a member is a founder is the server's list, for GET /api/me and the layout alike", () => {
    // The Map's page and its tab are drawn from what these say.
    const codeOf = (file: string) =>
      readFileSync(path.join(import.meta.dir, "../../..", file), "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "")
        .replace(/\s+/g, " ");
    expect(meDependencies.isFounder(TEST_FOUNDER_X_USER_ID)).toBe(true);
    expect(meDependencies.isFounder("1234567890123456789")).toBe(false);
    expect(meDependencies.isFounder("")).toBe(false);
    expect(codeOf("app/api/me/route.ts")).toContain(
      "return handleMe(meDependencies);"
    );
    // The layout's read takes the same, its session alone from the request's cookie.
    expect(codeOf("app/lib/server/me.ts")).toContain(
      "return await readMe({ ...meDependencies, sessionUser: () => findSessionUser(token), });"
    );
  });
});
