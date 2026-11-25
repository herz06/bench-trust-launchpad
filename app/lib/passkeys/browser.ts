/**
 * Sign-in passkeys in the browser: the prompts the server's options ask for
 * (wire.ts), and their answers as JSON for the server to check
 * (app/lib/server/webauthn-verify.ts).
 *
 * Browser only. Passkeys are ES256 (P-256), discoverable and always ask for
 * the member's PIN or biometrics, like pull keys (pull-keys/webauthn.ts), so
 * one passkey can serve both.
 */
import {
  compressSpki,
  freshBytes,
  publicKeyFromAttestationObject,
} from "../pull-keys/encoding";
import { ES256, explain, webauthn } from "../pull-keys/webauthn";
import {
  fromBase64url,
  toAssertionJSON,
  toAttestationJSON,
  type ApprovalOptionsJSON,
  type AssertionJSON,
  type AssertionOptionsJSON,
  type AttestationJSON,
  type CreationOptionsJSON,
  type CredentialDescriptorJSON,
} from "./wire";

export type CreatedPasskey = {
  attestation: AttestationJSON;
  credentialId: Uint8Array<ArrayBuffer>;
  /** Compressed P-256 key, 33 bytes (what a pull key is). */
  publicKey: Uint8Array;
};

export type PasskeyApproval = {
  assertion: AssertionJSON;
  credentialId: Uint8Array<ArrayBuffer>;
};

/** Whether this browser can use passkeys at all (an in-app browser often can't). */
export function passkeysAvailable(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.PublicKeyCredential === "function" &&
    typeof navigator !== "undefined" &&
    !!navigator.credentials
  );
}

function descriptors(
  list: readonly CredentialDescriptorJSON[]
): PublicKeyCredentialDescriptor[] {
  return list.map((descriptor) => ({
    type: "public-key" as const,
    id: fromBase64url(descriptor.id),
    // Browsers skip transports they don't know, so the list goes as it came.
    ...(descriptor.transports
      ? { transports: descriptor.transports as AuthenticatorTransport[] }
      : {}),
  }));
}

/** Creates a passkey with the server's options (a first passkey, an add, or a replacement). */
export async function createPasskeyFromOptions(
  options: CreationOptionsJSON
): Promise<CreatedPasskey> {
  let credential: Credential | null;
  try {
    // `hints` (WebAuthn level 3) isn't in TypeScript's DOM types yet.
    const publicKey: PublicKeyCredentialCreationOptions & {
      hints?: readonly ("client-device" | "security-key" | "hybrid")[];
    } = {
      rp: { id: options.rpId, name: options.rpName },
      user: {
        id: fromBase64url(options.user.id),
        name: options.user.name,
        displayName: options.user.displayName,
      },
      challenge: fromBase64url(options.challenge),
      pubKeyCredParams: [{ type: "public-key", alg: ES256 }],
      authenticatorSelection: {
        residentKey: "required",
        requireResidentKey: true,
        userVerification: "required",
      },
      // Kept on the device itself by default, as pull keys are (decided 2026-11-14).
      hints: ["client-device"],
      excludeCredentials: descriptors(options.excludeCredentials),
      attestation: "none",
      timeout: options.timeoutMs,
    };
    credential = await webauthn().create({ publicKey });
  } catch (error) {
    throw explain(error);
  }
  if (!(credential instanceof PublicKeyCredential))
    throw new Error("No passkey was created");
  const response = credential.response as AuthenticatorAttestationResponse;
  const algorithm = response.getPublicKeyAlgorithm?.();
  if (algorithm !== undefined && algorithm !== ES256)
    throw new Error("The passkey isn't ES256 (P-256), which Bench needs");
  const attestationObject = new Uint8Array(response.attestationObject);
  const spki = response.getPublicKey?.();
  const publicKey = spki
    ? compressSpki(new Uint8Array(spki))
    : publicKeyFromAttestationObject(attestationObject);
  const credentialId = freshBytes(new Uint8Array(credential.rawId));
  return {
    attestation: toAttestationJSON({
      credentialId,
      clientDataJSON: new Uint8Array(response.clientDataJSON),
      attestationObject,
      transports: response.getTransports?.() ?? [],
    }),
    credentialId,
    publicKey,
  };
}

/** Signs the server's challenge with one of the passkeys the options allow (any of the site's on this device when they name none). */
export function approveWithOptions(
  options: AssertionOptionsJSON
): Promise<PasskeyApproval> {
  return approveChallenge(options, fromBase64url(options.challenge));
}

/**
 * Signs `challenge` with one of the passkeys `options` allow: for an add,
 * whose approval signs `addApprovalChallenge` (wire.ts), computed here.
 */
export async function approveChallenge(
  options: ApprovalOptionsJSON,
  challenge: Uint8Array
): Promise<PasskeyApproval> {
  let credential: Credential | null;
  try {
    credential = await webauthn().get({
      publicKey: {
        rpId: options.rpId,
        challenge: freshBytes(challenge),
        allowCredentials: descriptors(options.allowCredentials),
        userVerification: "required",
        timeout: options.timeoutMs,
      },
    });
  } catch (error) {
    throw explain(error);
  }
  if (!(credential instanceof PublicKeyCredential))
    throw new Error("The passkey didn't sign");
  const response = credential.response as AuthenticatorAssertionResponse;
  const credentialId = freshBytes(new Uint8Array(credential.rawId));
  return {
    assertion: toAssertionJSON({
      credentialId,
      authenticatorData: new Uint8Array(response.authenticatorData),
      clientDataJSON: new Uint8Array(response.clientDataJSON),
      signatureDer: new Uint8Array(response.signature),
    }),
    credentialId,
  };
}
