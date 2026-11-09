/**
 * A software passkey for tests: a P-256 key in WebCrypto that answers WebAuthn
 * the way a browser's authenticator does. It produces authenticator data with
 * the RP ID hash and the user-present and user-verified flags, the standard
 * client data JSON, and an ES256 signature in DER over both. Its approvals go
 * through the dev page's own encoders (`toSignedApproval`), so the program
 * checks them for real.
 */
import {
  base64url,
  compressSpki,
  freshBytes,
  toSignedApproval,
  type SignedPasskeyApproval,
} from "@/app/lib/pull-keys/encoding";

export type SoftwarePasskey = {
  /** The compressed P-256 public key: what the program stores as a pull key. */
  publicKey: Uint8Array;
  /** Signs `challenge` as WebAuthn does; returns what a transaction carries. */
  approve(
    challenge: Uint8Array,
    expiresAt: bigint
  ): Promise<SignedPasskeyApproval>;
};

/** WebAuthn flags: user present (0x01) and user verified (0x04). */
const USER_PRESENT_AND_VERIFIED = 0x05;

const sha256 = async (bytes: Uint8Array) =>
  new Uint8Array(await crypto.subtle.digest("SHA-256", freshBytes(bytes)));

/** WebCrypto signs ECDSA as r‖s (IEEE P1363); WebAuthn returns ASN.1 DER. */
function rawToDer(raw: Uint8Array): Uint8Array {
  const integer = (bytes: Uint8Array) => {
    let start = 0;
    while (start < bytes.length - 1 && bytes[start] === 0) start += 1;
    const value = [...bytes.subarray(start)];
    const unsigned = value[0] & 0x80 ? [0, ...value] : value;
    return [0x02, unsigned.length, ...unsigned];
  };
  const body = [...integer(raw.subarray(0, 32)), ...integer(raw.subarray(32))];
  return Uint8Array.from([0x30, body.length, ...body]);
}

/** A new passkey for `origin`, whose host is the RP ID. */
export async function createSoftwarePasskey(
  origin: string
): Promise<SoftwarePasskey> {
  const { privateKey, publicKey: webCryptoKey } =
    await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["sign", "verify"]
    );
  const publicKey = compressSpki(
    new Uint8Array(await crypto.subtle.exportKey("spki", webCryptoKey))
  );
  const rpIdHash = await sha256(
    new TextEncoder().encode(new URL(origin).hostname)
  );
  return {
    publicKey,
    async approve(challenge, expiresAt) {
      const authenticatorData = Uint8Array.from([
        ...rpIdHash,
        USER_PRESENT_AND_VERIFIED,
        0,
        0,
        0,
        0, // signature counter
      ]);
      const clientDataJSON = new TextEncoder().encode(
        JSON.stringify({
          type: "webauthn.get",
          challenge: base64url(challenge),
          origin,
          crossOrigin: false,
        })
      );
      const signed = Uint8Array.from([
        ...authenticatorData,
        ...(await sha256(clientDataJSON)),
      ]);
      const raw = new Uint8Array(
        await crypto.subtle.sign(
          { name: "ECDSA", hash: "SHA-256" },
          privateKey,
          signed
        )
      );
      return toSignedApproval({
        publicKey,
        assertion: {
          authenticatorData,
          clientDataJSON,
          signatureDer: rawToDer(raw),
        },
        challenge,
        origin,
        expiresAt,
      });
    },
  };
}
