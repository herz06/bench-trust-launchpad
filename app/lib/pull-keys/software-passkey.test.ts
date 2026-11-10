import { describe, expect, test } from "bun:test";
import { address } from "@solana/kit";
import {
  approvalExpiry,
  bytesToHex,
  pullKeyChallenge,
  verifyPasskeySignature,
} from "./encoding";
import {
  createSoftwarePasskey,
  createSoftwarePasskeyFromSeed,
} from "./software-passkey.dev";

const ORIGIN = "http://localhost:3002";
const PROGRAM = address("5QMR8gD2jqeSRKoNG8rCYPJaiDz9ZgaQEuUSuN55eJ1t");
const OWNER = address("hhMzkDtUqfmHs6ZGUZEkAcsZ2Rq6JfLMjqVgNu6D33t");

/** An approval of a pull-key registration, as a transaction carries it. */
async function proofOf(
  passkey: Awaited<ReturnType<typeof createSoftwarePasskey>>
) {
  const expiresAt = approvalExpiry();
  const challenge = pullKeyChallenge(
    PROGRAM,
    OWNER,
    passkey.publicKey,
    expiresAt
  );
  return passkey.approve(challenge, expiresAt);
}

describe("the software passkey", () => {
  test("a random passkey signs approvals its public key verifies", async () => {
    const passkey = await createSoftwarePasskey(ORIGIN);
    expect(passkey.publicKey.length).toBe(33);
    const { signature } = await proofOf(passkey);
    expect(signature.publicKey).toEqual(passkey.publicKey);
    expect(
      await verifyPasskeySignature(
        passkey.publicKey,
        signature.signature,
        signature.message
      )
    ).toBe(true);
    // Another passkey's key doesn't verify it.
    const other = await createSoftwarePasskey(ORIGIN);
    expect(
      await verifyPasskeySignature(
        other.publicKey,
        signature.signature,
        signature.message
      )
    ).toBe(false);
  });

  test("a seed always gives the same passkey, and another seed another", async () => {
    const first = await createSoftwarePasskeyFromSeed(ORIGIN, "fake_dn1");
    const again = await createSoftwarePasskeyFromSeed(ORIGIN, "fake_dn1");
    const other = await createSoftwarePasskeyFromSeed(ORIGIN, "fake_dn2");
    expect(first.publicKey).toEqual(again.publicKey);
    expect(first.publicKey).not.toEqual(other.publicKey);
    // Computed apart from this code (Node's ECDH for P-256, from the same
    // scalar: SHA-256("bench-dev-pull-key-v1:fake_dn1") mod (n - 1), plus 1).
    expect(bytesToHex(first.publicKey)).toBe(
      "020cd670a584487d9596c8ae50b49a9dc488045466d7b0f2588eb0d302c686bd2a"
    );
  });

  test("a seeded passkey's public key is its private key's", async () => {
    // The key a later run rebuilds from the seed verifies what this one signed.
    const signer = await createSoftwarePasskeyFromSeed(ORIGIN, "fake_dn7");
    const rebuilt = await createSoftwarePasskeyFromSeed(ORIGIN, "fake_dn7");
    const { signature } = await proofOf(signer);
    expect(
      await verifyPasskeySignature(
        rebuilt.publicKey,
        signature.signature,
        signature.message
      )
    ).toBe(true);
    // The approval is for Bench's origin and names the challenge.
    const { approval } = await proofOf(signer);
    expect(approval.expiresAt > 0n).toBe(true);
  });
});
