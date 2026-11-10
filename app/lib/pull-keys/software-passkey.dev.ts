/**
 * A software passkey for tests and dev scripts: a P-256 key in WebCrypto that
 * answers WebAuthn the way a browser's authenticator does. It produces
 * authenticator data with the RP ID hash and the user-present and
 * user-verified flags, the standard client data JSON, and an ES256 signature
 * in DER over both. Its approvals go through the dev page's own encoders
 * (`toSignedApproval`), so the program checks them for real.
 *
 * Dev and test code only. `createSoftwarePasskeyFromSeed` derives the private
 * key from a public string, so anyone can compute it: it is for generated
 * members on local chains and devnet, whose pull keys later dev scripts must
 * be able to use again. scripts/check-production-build.mjs fails a production
 * build that contains `DEV_PULL_KEY_DOMAIN`.
 */
import {
  base64url,
  compressPoint,
  compressSpki,
  freshBytes,
  fromBase64url,
  toSignedApproval,
  type AssertionParts,
  type SignedPasskeyApproval,
} from "./encoding";

export type SoftwarePasskey = {
  /** The compressed P-256 public key: what the program stores as a pull key. */
  publicKey: Uint8Array;
  /** Signs `challenge` as WebAuthn does; returns what a browser's `navigator.credentials.get` does. */
  assert(challenge: Uint8Array): Promise<AssertionParts>;
  /** Signs `challenge` as WebAuthn does; returns what a transaction carries. */
  approve(
    challenge: Uint8Array,
    expiresAt: bigint
  ): Promise<SignedPasskeyApproval>;
};

/** Marks dev-only code: what a seeded passkey's private key is derived from. */
export const DEV_PULL_KEY_DOMAIN = "bench-dev-pull-key-v1";

/** WebAuthn flags: user present (0x01) and user verified (0x04). */
const USER_PRESENT_AND_VERIFIED = 0x05;
const P256 = { name: "ECDSA", namedCurve: "P-256" } as const;
/** The order of the P-256 group: a private key is a number from 1 to n - 1. */
const P256_ORDER =
  0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
/**
 * PKCS #8 of a P-256 private key up to its 32-byte scalar (RFC 5958 around
 * RFC 5915's ECPrivateKey, without the optional public key: the importer
 * computes it).
 */
const P256_PKCS8_PREFIX = [
  0x30, 0x41, 0x02, 0x01, 0x00, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce,
  0x3d, 0x02, 0x01, 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07,
  0x04, 0x27, 0x30, 0x25, 0x02, 0x01, 0x01, 0x04, 0x20,
];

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

/** The passkey for `origin` (whose host is the RP ID) around a P-256 key pair. */
async function passkeyFor(
  origin: string,
  privateKey: CryptoKey,
  publicKey: Uint8Array
): Promise<SoftwarePasskey> {
  const rpIdHash = await sha256(
    new TextEncoder().encode(new URL(origin).hostname)
  );
  async function assert(challenge: Uint8Array): Promise<AssertionParts> {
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
    return { authenticatorData, clientDataJSON, signatureDer: rawToDer(raw) };
  }
  return {
    publicKey,
    assert,
    async approve(challenge, expiresAt) {
      return toSignedApproval({
        publicKey,
        assertion: await assert(challenge),
        challenge,
        origin,
        expiresAt,
      });
    },
  };
}

/** A new passkey for `origin`, with a random key nobody can read back. */
export async function createSoftwarePasskey(
  origin: string
): Promise<SoftwarePasskey> {
  const { privateKey, publicKey: webCryptoKey } =
    await crypto.subtle.generateKey(P256, false, ["sign", "verify"]);
  const publicKey = compressSpki(
    new Uint8Array(await crypto.subtle.exportKey("spki", webCryptoKey))
  );
  return passkeyFor(origin, privateKey, publicKey);
}

/**
 * The passkey for `origin` whose key follows from `seed`: the same seed gives
 * the same passkey every time, so a later run can approve with a pull key an
 * earlier run registered. Anyone who knows the seed can too: generated
 * members only.
 */
export async function createSoftwarePasskeyFromSeed(
  origin: string,
  seed: string
): Promise<SoftwarePasskey> {
  const digest = await sha256(
    new TextEncoder().encode(`${DEV_PULL_KEY_DOMAIN}:${seed}`)
  );
  // A number from 1 to n - 1, as 32 big-endian bytes.
  const number = digest.reduce(
    (value, byte) => (value << 8n) | BigInt(byte),
    0n
  );
  const scalar = ((number % (P256_ORDER - 1n)) + 1n)
    .toString(16)
    .padStart(64, "0");
  const scalarBytes = Uint8Array.from({ length: 32 }, (_, i) =>
    parseInt(scalar.slice(2 * i, 2 * i + 2), 16)
  );
  const privateKey = await crypto.subtle.importKey(
    "pkcs8",
    Uint8Array.from([...P256_PKCS8_PREFIX, ...scalarBytes]),
    P256,
    true,
    ["sign"]
  );
  // The private key's JWK names the public point.
  const { x, y } = await crypto.subtle.exportKey("jwk", privateKey);
  if (!x || !y) throw new Error("No public key for the seeded passkey");
  return passkeyFor(
    origin,
    privateKey,
    compressPoint(fromBase64url(x), fromBase64url(y))
  );
}
