import { describe, expect, test } from "bun:test";
import "./test-env";
import { mePayloadOf, readMe, type MeUser } from "./me";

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
      terms: true,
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
      onboarded: true,
      terms: true,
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

  test("before a Bench handle and a name are chosen, X's stand in", () => {
    const fresh: MeUser = {
      ...row,
      benchHandle: null,
      name: null,
      onboardedAt: null,
    };
    expect(
      mePayloadOf(fresh, { wallet: null, network: false, terms: false })
    ).toMatchObject({
      handle: "lena_x",
      benchHandle: null,
      name: "Lena on X",
      wallet: null,
      network: false,
      onboarded: false,
      terms: false,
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
      acceptedTerms: async () => {
        asked += 1;
        return true;
      },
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
      acceptedTerms: async (userId) => userId === row.id,
    });
    expect(me).toMatchObject({
      wallet: "So1Address",
      network: true,
      terms: true,
    });
  });

  test("a member who hasn't accepted the terms as they stand is told so, whatever else is true of them", async () => {
    const me = await readMe({
      sessionUser: async () => row,
      memberWallet: async () => "So1Address",
      isNetworkMember: async () => true,
      acceptedTerms: async () => false,
    });
    expect(me).toMatchObject({ onboarded: true, network: true, terms: false });
  });
});
