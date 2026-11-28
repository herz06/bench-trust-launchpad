import "./test-env";
import { describe, expect, test } from "bun:test";
import { createHash, createHmac, hkdfSync, randomBytes } from "node:crypto";
import { openWallet, sealWallet, walletLookupHash } from "./wallet-crypto";
import { TEST_WALLET_ENCRYPTION_KEY } from "./test-env";
import {
  KEYED_HASH_PREFIX,
  keyedHash,
  makeStopChallenge,
  openPasskeyKey,
  openSignInToken,
  sealPasskeyKey,
  sealSignInToken,
  sameText,
  STOP_CHALLENGE_BYTES,
  stopChallengeExpiry,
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

  test("doesn't open with its tag cut short: only the whole 16 bytes are checked", () => {
    const sealed = sealPasskeyKey(MEMBER, "credential-1", KEY);
    const [version, iv, tag, body] = sealed.split(".");
    const whole = Buffer.from(tag, "base64url");
    expect(whole.length).toBe(16);
    // The tag's own first bytes: GCM would check only those, were they taken.
    for (const length of [4, 8, 12, 15]) {
      const cut = whole.subarray(0, length).toString("base64url");
      expect(() =>
        openPasskeyKey(
          MEMBER,
          "credential-1",
          [version, iv, cut, body].join(".")
        )
      ).toThrow("Invalid sealed value");
    }
    // Nor with a byte too many.
    const longer = Buffer.concat([whole, Buffer.of(0)]).toString("base64url");
    expect(() =>
      openPasskeyKey(
        MEMBER,
        "credential-1",
        [version, iv, longer, body].join(".")
      )
    ).toThrow("Invalid sealed value");
    expect(openPasskeyKey(MEMBER, "credential-1", sealed)).toEqual(KEY);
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

  test("doesn't open with its tag cut short", () => {
    const sealed = sealSignInToken("step-1", MEMBER, "header.claims.signature");
    const [version, iv, tag, body] = sealed.split(".");
    const cut = Buffer.from(tag, "base64url")
      .subarray(0, 4)
      .toString("base64url");
    expect(() =>
      openSignInToken("step-1", MEMBER, [version, iv, cut, body].join("."))
    ).toThrow("Invalid sealed value");
  });
});

describe("the stop page's challenge", () => {
  const EXPIRES = new Date("2026-12-01T12:05:00Z");

  test("is 32 bytes, says when it runs out, and is new each time", () => {
    const one = makeStopChallenge(EXPIRES);
    const two = makeStopChallenge(EXPIRES);
    expect(one.length).toBe(STOP_CHALLENGE_BYTES);
    expect(one.length).toBe(32);
    expect(stopChallengeExpiry(one)).toEqual(EXPIRES);
    expect(stopChallengeExpiry(two)).toEqual(EXPIRES);
    expect(Buffer.from(one).equals(Buffer.from(two))).toBe(false);
    // To the second, rounded down.
    expect(
      stopChallengeExpiry(
        makeStopChallenge(new Date("2026-12-01T12:05:00.999Z"))
      )
    ).toEqual(EXPIRES);
  });

  test("is Bench's only: any bit changed, or bytes Bench didn't make, are no challenge", () => {
    const made = makeStopChallenge(EXPIRES);
    for (let byte = 0; byte < made.length; byte++)
      for (const bit of [0x01, 0x80]) {
        const changed = Uint8Array.from(made);
        changed[byte] ^= bit;
        expect(stopChallengeExpiry(changed)).toBeNull();
      }
    expect(stopChallengeExpiry(new Uint8Array(32))).toBeNull();
    expect(stopChallengeExpiry(Uint8Array.from(randomBytes(32)))).toBeNull();
    // Another length, even the same bytes cut or one more.
    expect(stopChallengeExpiry(made.subarray(0, 31))).toBeNull();
    expect(stopChallengeExpiry(Uint8Array.from([...made, 0]))).toBeNull();
    expect(stopChallengeExpiry(new Uint8Array(0))).toBeNull();
  });

  test("a later expiry can't be written into one: the MAC covers it", () => {
    const made = Buffer.from(makeStopChallenge(EXPIRES));
    const moved = Buffer.from(made);
    moved.writeUInt32BE(made.readUInt32BE(0) + 3600, 0);
    expect(stopChallengeExpiry(Uint8Array.from(moved))).toBeNull();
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

describe("keyed hashes (the second review's H-31)", () => {
  /** The HMAC as the server must make it: HKDF-SHA256 of the key with the label, then HMAC-SHA256. */
  const expected = (label: string, value: string) =>
    `k1.${createHmac(
      "sha256",
      Buffer.from(
        hkdfSync(
          "sha256",
          Buffer.from(TEST_WALLET_ENCRYPTION_KEY, "base64"),
          Buffer.alloc(0),
          label,
          32
        )
      )
    )
      .update(value)
      .digest("base64url")}`;

  test("are k1. and the HMAC under the label's own subkey: the same value, the same hash", () => {
    for (const label of [
      "bench-session-id-v1",
      "bench-code-hash-v1",
    ] as const) {
      expect(keyedHash(label, "value")).toBe(expected(label, "value"));
      expect(keyedHash(label, "value")).toBe(keyedHash(label, "value"));
      expect(keyedHash(label, "value")).toStartWith(KEYED_HASH_PREFIX);
      // 32 bytes in base64url after the prefix: never a plain hash's 64 hex digits.
      expect(keyedHash(label, "value")).toMatch(/^k1\.[A-Za-z0-9_-]{43}$/);
    }
  });

  test("each label has its own subkey, none of them a wallet's, and none is a plain hash", () => {
    const session = keyedHash("bench-session-id-v1", "value");
    const code = keyedHash("bench-code-hash-v1", "value");
    expect(session).not.toBe(code);
    expect(session).not.toContain(walletLookupHash("value"));
    expect(code).not.toContain(walletLookupHash("value"));
    const plain = createHash("sha256").update("value").digest();
    for (const hash of [session, code]) {
      expect(hash).not.toContain(plain.toString("hex"));
      expect(hash).not.toContain(plain.toString("base64url"));
    }
    expect(keyedHash("bench-code-hash-v1", "value")).not.toBe(
      keyedHash("bench-code-hash-v1", "values")
    );
  });

  test("two stored texts are compared whole", () => {
    expect(sameText("k1.abc", "k1.abc")).toBe(true);
    expect(sameText("k1.abc", "k1.abd")).toBe(false);
    expect(sameText("k1.abc", "k1.ab")).toBe(false);
    expect(sameText("k1.abc", "K1.ABC")).toBe(false);
    expect(sameText("", "")).toBe(true);
  });
});
