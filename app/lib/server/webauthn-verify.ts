import "server-only";
import { createHash, timingSafeEqual } from "node:crypto";
import {
  attestedCredential,
  authenticatorDataOf,
  base64url,
  derToLowS,
  fromBase64url,
  signedMessage,
  verifyPasskeySignature,
} from "@/app/lib/pull-keys/encoding";
import type { AssertionJSON, AttestationJSON } from "@/app/lib/passkeys/wire";

/**
 * Bench's server checks a sign-in passkey itself (docs/connections-and-approvals.md,
 * Wallet authority): before a signing session is opened, before a passkey is
 * added, removed or a replacement stopped, and before an email change. What
 * the browser sends is the WebAuthn answer as JSON (passkeys/wire.ts); every
 * part of it is checked here, none is trusted:
 *
 * - client data: parsed as JSON, never matched by prefix; the type, the
 *   challenge Bench made, Bench's exact origin; never made inside another
 *   site's frame (`crossOrigin`, `topOrigin`);
 * - authenticator data: the hash of Bench's RP ID, user presence and user
 *   verification (the PIN or biometric check);
 * - the ES256 signature over both, with the member's own key (an assertion),
 *   or the new key itself (an attestation: a COSE ES256 key whose point is on
 *   P-256, and the same credential id as the browser named). An
 *   attestation's statement isn't read: Bench doesn't ask which device made
 *   a passkey.
 *
 * No sign counter: synced passkeys always send 0, and a counter kept here
 * could match a member's rows to their pull key's approvals on-chain.
 */

/** Why a passkey's answer was refused. The member reads a general message; logs get the reason. */
export class WebAuthnError extends Error {
  constructor(readonly reason: string) {
    super(`passkey refused: ${reason}`);
    this.name = "WebAuthnError";
  }
}

export type Expected = {
  /** The challenge Bench made for this ceremony (32 bytes). */
  challenge: Uint8Array;
  /** Bench's RP ID (PASSKEY_RP_ID). */
  rpId: string;
  /** Bench's origin (PASSKEY_ORIGIN, the same as APP_ORIGIN). */
  origin: string;
};

const MAX_CLIENT_DATA = 2048;
const MAX_AUTHENTICATOR_DATA = 1024;
const MAX_ATTESTATION_OBJECT = 8192;
const MAX_SIGNATURE = 72;
/** Flags: user present, user verified, attested credential data. */
const UP = 0x01;
const UV = 0x04;
const AT = 0x40;
const ED = 0x80;

function refuse(reason: string): never {
  throw new WebAuthnError(reason);
}

function bytesOf(text: string, maxLength: number, what: string): Uint8Array {
  let bytes: Uint8Array;
  try {
    bytes = fromBase64url(text);
  } catch {
    refuse(`${what} isn't base64url`);
  }
  // Only the canonical spelling: no padding tricks, no stray bits.
  if (base64url(bytes) !== text) refuse(`${what} isn't canonical base64url`);
  if (bytes.length === 0 || bytes.length > maxLength)
    refuse(`${what} has a wrong length`);
  return bytes;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

function sha256(bytes: Uint8Array): Uint8Array {
  return new Uint8Array(createHash("sha256").update(bytes).digest());
}

/** Client data, read as JSON and checked member by member. */
function checkClientData(
  clientDataJSON: Uint8Array,
  type: "webauthn.get" | "webauthn.create",
  expected: Expected
): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(clientDataJSON)
    );
  } catch {
    refuse("the client data isn't JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    refuse("the client data isn't an object");
  const data = parsed as Record<string, unknown>;
  if (data.type !== type) refuse(`the client data's type isn't ${type}`);
  if (typeof data.challenge !== "string")
    refuse("the client data has no challenge");
  const challenge = bytesOf(data.challenge, 64, "the challenge");
  if (!sameBytes(challenge, expected.challenge))
    refuse("the challenge isn't the one Bench made");
  if (data.origin !== expected.origin)
    refuse("the passkey answered for another origin");
  if (data.crossOrigin !== undefined && data.crossOrigin !== false)
    refuse("the passkey answered inside another site's frame");
  if (data.topOrigin !== undefined)
    refuse("the passkey answered inside another site's frame");
}

/** Authenticator data's RP ID hash and flags. */
function checkAuthenticatorData(
  authenticatorData: Uint8Array,
  rpId: string,
  ceremony: "get" | "create"
): void {
  if (authenticatorData.length < 37)
    refuse("the authenticator data is too short");
  const rpIdHash = sha256(new TextEncoder().encode(rpId));
  if (!sameBytes(authenticatorData.subarray(0, 32), rpIdHash))
    refuse("the passkey belongs to another site (RP ID)");
  const flags = authenticatorData[32];
  if (!(flags & UP)) refuse("the user wasn't present");
  if (!(flags & UV)) refuse("the user wasn't verified (no PIN or biometric)");
  if (ceremony === "get") {
    // An assertion never carries a new credential, and only extensions may follow.
    if (flags & AT) refuse("an assertion carries a new credential");
    if (!(flags & ED) && authenticatorData.length !== 37)
      refuse("the authenticator data has trailing bytes");
  } else if (!(flags & AT)) {
    refuse("the new passkey's data has no credential");
  }
}

/**
 * Checks a sign-in assertion: `navigator.credentials.get()`'s answer over
 * `expected.challenge`, by `publicKey` (the member's own, opened from their
 * row). Throws a WebAuthnError otherwise.
 */
export async function verifyAssertion(
  assertion: AssertionJSON,
  expected: Expected & { publicKey: Uint8Array }
): Promise<void> {
  const clientDataJSON = bytesOf(
    assertion.clientDataJSON,
    MAX_CLIENT_DATA,
    "the client data"
  );
  const authenticatorData = bytesOf(
    assertion.authenticatorData,
    MAX_AUTHENTICATOR_DATA,
    "the authenticator data"
  );
  const signatureDer = bytesOf(
    assertion.signature,
    MAX_SIGNATURE,
    "the signature"
  );
  bytesOf(assertion.credentialId, 1023, "the credential id");
  checkClientData(clientDataJSON, "webauthn.get", expected);
  checkAuthenticatorData(authenticatorData, expected.rpId, "get");
  let signature: Uint8Array;
  try {
    signature = derToLowS(signatureDer);
  } catch {
    refuse("the signature isn't an ES256 signature");
  }
  let valid = false;
  try {
    valid = await verifyPasskeySignature(
      expected.publicKey,
      signature,
      signedMessage(authenticatorData, clientDataJSON)
    );
  } catch {
    refuse("the key can't check a signature");
  }
  if (!valid) refuse("the signature doesn't match the passkey");
}

export type VerifiedPasskey = {
  credentialId: Uint8Array;
  /** Compressed P-256 key, 33 bytes. */
  publicKey: Uint8Array;
};

/**
 * Checks a new passkey: `navigator.credentials.create()`'s answer over
 * `expected.challenge`. Returns its credential id and key. Throws a
 * WebAuthnError otherwise.
 */
export async function verifyAttestation(
  attestation: AttestationJSON,
  expected: Expected
): Promise<VerifiedPasskey> {
  const clientDataJSON = bytesOf(
    attestation.clientDataJSON,
    MAX_CLIENT_DATA,
    "the client data"
  );
  const attestationObject = bytesOf(
    attestation.attestationObject,
    MAX_ATTESTATION_OBJECT,
    "the attestation object"
  );
  const namedId = bytesOf(attestation.credentialId, 1023, "the credential id");
  checkClientData(clientDataJSON, "webauthn.create", expected);
  let authenticatorData: Uint8Array;
  try {
    authenticatorData = authenticatorDataOf(attestationObject);
  } catch {
    refuse("the attestation object can't be read");
  }
  if (authenticatorData.length > MAX_AUTHENTICATOR_DATA + 1100)
    refuse("the authenticator data is too long");
  checkAuthenticatorData(authenticatorData, expected.rpId, "create");
  let credential: ReturnType<typeof attestedCredential>;
  try {
    credential = attestedCredential(authenticatorData);
  } catch (error) {
    refuse(
      error instanceof Error ? error.message : "the new key can't be read"
    );
  }
  if (!sameBytes(credential.credentialId, namedId))
    refuse("the credential id isn't the one the browser named");
  return {
    credentialId: credential.credentialId,
    publicKey: credential.publicKey,
  };
}
