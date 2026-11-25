import "./test-env";
import { describe, expect, test } from "bun:test";
import { openWallet, sealWallet } from "./wallet-crypto";
import {
  openPasskeyKey,
  openSignInToken,
  sealPasskeyKey,
  sealSignInToken,
} from "./passkey-crypto";

const KEY = Uint8Array.from([0x02, ...new Uint8Array(32).fill(7)]);
const MEMBER = "6f0c6a4e-1f7e-4c55-9a39-7c2a0c3f1b11";
const OTHER = "0b9f3c7a-2d4e-4f61-8a5b-1c2d3e4f5a6b";

describe("a passkey's key", () => {
  test("opens again for its member and credential", () => {
    const sealed = sealPasskeyKey(MEMBER, "credential-1", KEY);
    expect(openPasskeyKey(MEMBER, "credential-1", sealed)).toEqual(KEY);
  });

  test("is sealed fresh each time: the same key never reads the same", () => {
    expect(sealPasskeyKey(MEMBER, "credential-1", KEY)).not.toBe(
      sealPasskeyKey(MEMBER, "credential-1", KEY)
    );
  });

  test("doesn't open on another member's row or under another credential", () => {
    const sealed = sealPasskeyKey(MEMBER, "credential-1", KEY);
    expect(() => openPasskeyKey(OTHER, "credential-1", sealed)).toThrow();
    expect(() => openPasskeyKey(MEMBER, "credential-2", sealed)).toThrow();
  });

  test("doesn't open once changed", () => {
    const sealed = sealPasskeyKey(MEMBER, "credential-1", KEY);
    const [version, iv, tag, body] = sealed.split(".");
    const flipped = Buffer.from(body, "base64url");
    flipped[0] ^= 1;
    expect(() =>
      openPasskeyKey(
        MEMBER,
        "credential-1",
        [version, iv, tag, flipped.toString("base64url")].join(".")
      )
    ).toThrow();
    expect(() =>
      openPasskeyKey(MEMBER, "credential-1", `${sealed}.x`)
    ).toThrow();
  });

  test("is only ever a 33-byte key", () => {
    expect(() => sealPasskeyKey(MEMBER, "c", new Uint8Array(65))).toThrow();
  });
});

describe("X's token in a sign-in step", () => {
  test("opens again for its step and member only", () => {
    const sealed = sealSignInToken("step-1", MEMBER, "header.claims.signature");
    expect(openSignInToken("step-1", MEMBER, sealed)).toBe(
      "header.claims.signature"
    );
    expect(() => openSignInToken("step-2", MEMBER, sealed)).toThrow();
    expect(() => openSignInToken("step-1", OTHER, sealed)).toThrow();
  });
});

test("each kind of value has its own key: none opens as another, nor as a wallet", () => {
  const key = sealPasskeyKey(MEMBER, "credential-1", KEY);
  const token = sealSignInToken(MEMBER, "credential-1", "token");
  // The same row ids, the other kind's opener.
  expect(() => openSignInToken(MEMBER, "credential-1", key)).toThrow();
  expect(() => openPasskeyKey(MEMBER, "credential-1", token)).toThrow();
  // wallet-crypto.ts's subkey doesn't open them, and theirs doesn't open a wallet.
  expect(() => openWallet(MEMBER, key)).toThrow();
  const wallet = sealWallet(MEMBER, {
    turnkeySubOrganizationId: "sub",
    turnkeyWalletId: "wallet",
    walletAddress: "address",
  });
  expect(() =>
    openPasskeyKey(MEMBER, "credential-1", wallet.walletCiphertext)
  ).toThrow();
});
