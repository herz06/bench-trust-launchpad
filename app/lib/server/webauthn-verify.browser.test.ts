/**
 * Answers a real browser made (Edge's DevTools test authenticator, captured
 * on the dev server on 2026-11-25): its CBOR, its client data and its
 * signature as a browser spells them, not as Bench's own tests do.
 */
import { describe, expect, test } from "bun:test";
import "./test-env";
import { assertionSchema, attestationSchema } from "../passkeys/wire";
import { base64url, fromBase64url } from "../pull-keys/encoding";
import fixture from "./test-fixtures/passkey-edge-virtual.json";
import {
  verifyAssertion,
  verifyAttestation,
  WebAuthnError,
} from "./webauthn-verify";

const expected = { rpId: fixture.rpId, origin: fixture.origin };
// Read as Bench's routes read a browser's answer.
const attestation = attestationSchema.parse(fixture.attestation);
const assertion = assertionSchema.parse(fixture.assertion);
const createChallenge = fromBase64url(fixture.createChallenge);
const assertChallenge = fromBase64url(fixture.assertChallenge);

describe("a real browser's answers", () => {
  test("its new passkey is taken, and that passkey's key checks its sign-in", async () => {
    const created = await verifyAttestation(attestation, {
      ...expected,
      challenge: createChallenge,
    });
    expect(base64url(created.credentialId)).toBe(
      fixture.attestation.credentialId
    );
    expect(created.publicKey).toHaveLength(33);
    await verifyAssertion(assertion, {
      ...expected,
      challenge: assertChallenge,
      publicKey: created.publicKey,
    });
  });

  test("for another challenge, origin or RP ID, both are refused", async () => {
    const created = await verifyAttestation(attestation, {
      ...expected,
      challenge: createChallenge,
    });
    for (const other of [
      { challenge: assertChallenge },
      { origin: "http://localhost:3002" },
      { rpId: "bench.markets" },
    ]) {
      await expect(
        verifyAttestation(attestation, {
          ...expected,
          challenge: createChallenge,
          ...other,
        })
      ).rejects.toBeInstanceOf(WebAuthnError);
      await expect(
        verifyAssertion(assertion, {
          ...expected,
          challenge: assertChallenge,
          publicKey: created.publicKey,
          ...(other.challenge ? { challenge: createChallenge } : other),
        })
      ).rejects.toBeInstanceOf(WebAuthnError);
    }
  });
});
