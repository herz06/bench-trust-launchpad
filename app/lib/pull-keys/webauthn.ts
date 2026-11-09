/**
 * Bench's pull keys in the browser: creating a passkey and approving a
 * challenge with one (docs/connections-and-approvals.md, Wallet authority).
 *
 * Browser only. Nothing here talks to a server: the public key and the
 * assertion go into a transaction (transactions.ts), and only that leaves the
 * browser. Passkeys are ES256 (P-256), discoverable, and always ask for the
 * member's PIN or biometrics, because the program requires user verification.
 */
import {
  compressSpki,
  freshBytes,
  publicKeyFromAttestationObject,
  type AssertionParts,
} from "./encoding";

/** COSE algorithm id of ES256 (ECDSA with P-256 and SHA-256), the only one the precompile checks. */
const ES256 = -7;
const TIMEOUT_MS = 120_000;

export type NewPasskey = {
  credentialId: Uint8Array<ArrayBuffer>;
  /** Compressed P-256 key, 33 bytes: what the program stores as a pull key. */
  publicKey: Uint8Array;
};

export type PasskeyAssertion = AssertionParts & {
  /** Which passkey signed. */
  credentialId: Uint8Array<ArrayBuffer>;
};

function webauthn(): CredentialsContainer {
  if (
    typeof window === "undefined" ||
    !window.PublicKeyCredential ||
    !navigator.credentials
  ) {
    throw new Error("This browser doesn't support passkeys");
  }
  return navigator.credentials;
}

/** The browser's errors in words a member can act on. */
function explain(error: unknown): Error {
  if (error instanceof DOMException) {
    if (error.name === "NotAllowedError")
      return new Error("The passkey prompt was cancelled or timed out");
    if (error.name === "InvalidStateError")
      return new Error("This device already has that passkey");
    if (error.name === "SecurityError")
      return new Error(
        "Passkeys don't work on this address (check the origin)"
      );
  }
  return error instanceof Error ? error : new Error(String(error));
}

/**
 * Creates a passkey for Bench's site. A fresh user id each time, so a second
 * passkey on the same device is a separate credential instead of replacing
 * the first (which would leave a registered key without its private key).
 */
export async function createPasskey(options: {
  rpId: string;
  rpName?: string;
  userName: string;
  userDisplayName?: string;
}): Promise<NewPasskey> {
  let credential: Credential | null;
  try {
    credential = await webauthn().create({
      publicKey: {
        rp: { id: options.rpId, name: options.rpName ?? "Bench" },
        user: {
          id: crypto.getRandomValues(new Uint8Array(16)),
          name: options.userName,
          displayName: options.userDisplayName ?? options.userName,
        },
        // Nobody checks this challenge: the new key's proof is a separate approval.
        challenge: crypto.getRandomValues(new Uint8Array(32)),
        pubKeyCredParams: [{ type: "public-key", alg: ES256 }],
        authenticatorSelection: {
          residentKey: "required",
          requireResidentKey: true,
          userVerification: "required",
        },
        attestation: "none",
        timeout: TIMEOUT_MS,
      },
    });
  } catch (error) {
    throw explain(error);
  }
  if (!(credential instanceof PublicKeyCredential))
    throw new Error("No passkey was created");
  const response = credential.response as AuthenticatorAttestationResponse;
  const algorithm = response.getPublicKeyAlgorithm?.();
  if (algorithm !== undefined && algorithm !== ES256) {
    throw new Error(
      "The passkey isn't ES256 (P-256), which Bench's program needs"
    );
  }
  const spki = response.getPublicKey?.();
  const publicKey = spki
    ? compressSpki(new Uint8Array(spki))
    : publicKeyFromAttestationObject(
        new Uint8Array(response.attestationObject)
      );
  return {
    credentialId: freshBytes(new Uint8Array(credential.rawId)),
    publicKey,
  };
}

/**
 * Signs `challenge` with a passkey. `allowCredentialIds` narrows the prompt to
 * those passkeys; without it, the browser offers every passkey for the site.
 */
export async function approveWithPasskey(options: {
  rpId: string;
  challenge: Uint8Array;
  allowCredentialIds?: readonly Uint8Array[];
}): Promise<PasskeyAssertion> {
  let credential: Credential | null;
  try {
    credential = await webauthn().get({
      publicKey: {
        rpId: options.rpId,
        challenge: freshBytes(options.challenge),
        allowCredentials: options.allowCredentialIds?.map((id) => ({
          type: "public-key" as const,
          id: freshBytes(id),
        })),
        userVerification: "required",
        timeout: TIMEOUT_MS,
      },
    });
  } catch (error) {
    throw explain(error);
  }
  if (!(credential instanceof PublicKeyCredential))
    throw new Error("The passkey didn't sign");
  const response = credential.response as AuthenticatorAssertionResponse;
  return {
    credentialId: freshBytes(new Uint8Array(credential.rawId)),
    authenticatorData: new Uint8Array(response.authenticatorData),
    clientDataJSON: new Uint8Array(response.clientDataJSON),
    signatureDer: new Uint8Array(response.signature),
  };
}
