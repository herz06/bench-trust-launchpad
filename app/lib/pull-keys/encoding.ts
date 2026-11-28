/**
 * Byte encodings for Bench's pull keys, the passkeys that approve a pull and
 * key changes (docs/connections-and-approvals.md, Wallet authority), and for
 * Bench's approval of a first key or a replacement (since 2026-11-26).
 *
 * They mirror the program's passkey checks (anchor/programs/bench/src/passkey.rs)
 * and its key approvals (approval.rs), and are tested against its golden
 * vectors (anchor/programs/bench/tests/fixtures/vectors.json). No Node-only
 * APIs: this runs in browsers, Node and Bun.
 */
import { sha256 } from "@noble/hashes/sha2.js";
import {
  bytesToHex,
  concatBytes,
  hexToBytes,
  utf8ToBytes,
} from "@noble/hashes/utils.js";
import {
  address,
  getAddressDecoder,
  getAddressEncoder,
  type Address,
  type Instruction,
  type ReadonlyUint8Array,
} from "@solana/kit";
import type {
  ClientDataArgs,
  PasskeyApprovalArgs,
} from "../../generated/bench";

/** Solana's secp256r1 (P-256) signature-verification precompile (SIMD-0075). */
export const SECP256R1_PROGRAM_ADDRESS = address(
  "Secp256r1SigVerify1111111111111111111111111"
);

/** A compressed P-256 public key: 0x02 or 0x03, then x. */
export const PASSKEY_LEN = 33;
/** Domain of a new key's proof (program: `PULL_KEY_DOMAIN`). */
export const PULL_KEY_DOMAIN = "bench-pullkey-v1";
/** Domain of a registered key's approval of a key change (program: `KEY_CHANGE_DOMAIN`). */
export const KEY_CHANGE_DOMAIN = "bench-keychange-v1";
/** Domain of a registered key's approval of a pull (program: `PULL_DOMAIN`). */
export const PULL_DOMAIN = "bench-pull-v1";
/**
 * The one key change a registered key approves, as signed in the approval's
 * challenge (program: `KEY_CHANGE_CANCEL_RECOVERY`). Actions 1 and 2 were
 * adding and removing a key, removed on 2026-11-28.
 */
export const KeyChangeAction = {
  CancelRecovery: 3,
} as const;
export type KeyChangeAction =
  (typeof KeyChangeAction)[keyof typeof KeyChangeAction];
/** The program refuses approvals valid for longer than this (seconds). */
export const MAX_APPROVAL_LIFETIME = 300;
/**
 * How long the browser makes an approval valid, counted from the chain's
 * clock (approvalExpiry): 4 minutes, room for a passkey prompt of up to 2
 * minutes, the wallet's signature and the landing. The program measures
 * the expiry against its own clock and allows at most 300 seconds, so the
 * minute left over keeps a reading of the clock a little ahead of the
 * cluster inside that.
 */
export const APPROVAL_LIFETIME = 240;
/** A recovery replaces the keys this long after it starts (program: `RECOVERY_DELAY`). */
export const RECOVERY_DELAY = 604_800;

/** Solana's Ed25519 signature-verification precompile: Bench's approvals reach the program as one. */
export const ED25519_PROGRAM_ADDRESS = address(
  "Ed25519SigVerify111111111111111111111111111"
);
/**
 * Domain of Bench's approval of a pull key (program: `KEY_APPROVAL_DOMAIN`;
 * since 2026-11-26, the audit's findings H003 and H002).
 */
export const KEY_APPROVAL_DOMAIN = "bench-keyapproval-v1";
/** A key approval's message: the domain (20), program id and owner (32 each), the key (33), the step (1), `expires_at` (8). */
export const KEY_APPROVAL_MESSAGE_LENGTH = 126;
/**
 * The steps Bench approves a key for, as signed in the approval (program:
 * `KEY_APPROVAL_FIRST_KEY`, `KEY_APPROVAL_REPLACEMENT`).
 */
export const KeyApprovalStep = {
  /** The owner's first pull key: `register_pull_key`. */
  FirstKey: 1,
  /** A replacement of their keys: `start_pull_key_recovery`. */
  Replacement: 2,
} as const;
export type KeyApprovalStep =
  (typeof KeyApprovalStep)[keyof typeof KeyApprovalStep];
/** The program refuses a key approval valid for longer than this, by its clock (program: `MAX_KEY_APPROVAL_LIFETIME`). */
export const MAX_KEY_APPROVAL_LIFETIME = 300;
/**
 * How far ahead of the chain's clock Bench's backend issues a key approval:
 * 4 minutes, room for the wallet's signature and the landing, since Bench is
 * asked only once the passkey's prompt is over. The minute left of the
 * program's 300 seconds keeps a reading of the clock a little ahead of the
 * cluster inside them, as for the passkeys' own approvals.
 */
export const KEY_APPROVAL_LIFETIME = 240;

/** Chrome adds this member to clientDataJSON about one time in five, to discourage template matching. */
export const CHROME_EXTRA_MEMBER =
  ',"other_keys_can_be_added_here":"do not compare clientDataJSON against a template. See https://goo.gl/yabPex"';
const CLIENT_DATA_PREFIX = '{"type":"webauthn.get","challenge":"';
/**
 * What a browser writes right after the origin when the page that asked
 * for the approval is shown inside another site's frame (WebAuthn's
 * clientDataJSON, followed by that site's `topOrigin`).
 */
const CROSS_ORIGIN_TRUE = ',"crossOrigin":true';
/** Why an approval made inside another site's frame is refused, in the words a member reads. */
export const FRAMED_APPROVAL_REFUSAL =
  "Passkey approvals for Bench can't be made while Bench is shown inside another website. Open Bench directly, then try again.";

/** Authenticator data flags: user present, user verified, attested credential data included. */
const FLAG_USER_PRESENT = 0x01;
const FLAG_USER_VERIFIED = 0x04;
const FLAG_ATTESTED_CREDENTIAL = 0x40;
/** Authenticator data before any extensions: rpIdHash (32), flags (1), signCount (4). */
const AUTHENTICATOR_DATA_MIN = 37;

/** P-256 curve: field prime, curve constant b, group order. a = -3. */
const P256_P =
  0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn;
const P256_B =
  0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn;
const P256_N =
  0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const HALF_N = P256_N >> 1n;

/** SubjectPublicKeyInfo of an uncompressed P-256 key, up to the point's 0x04 byte. */
const P256_SPKI_PREFIX = hexToBytes(
  "3059301306072a8648ce3d020106082a8648ce3d030107034200"
);

export { bytesToHex, hexToBytes };

// ---------------------------------------------------------------- bytes

/** Copies bytes into a fresh ArrayBuffer-backed array (what WebAuthn and WebCrypto accept). */
export function freshBytes(bytes: ArrayLike<number>): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(bytes.length));
  out.set(bytes);
  return out;
}

function startsWith(bytes: Uint8Array, prefix: Uint8Array): boolean {
  return (
    bytes.length >= prefix.length &&
    prefix.every((value, index) => bytes[index] === value)
  );
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && startsWith(a, b);
}

/** Base64url without padding, as WebAuthn encodes challenges and credential ids. */
export function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const value of bytes) binary += String.fromCharCode(value);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export function fromBase64url(text: string): Uint8Array<ArrayBuffer> {
  const base64 = text.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "="));
  return freshBytes(Array.from(binary, (char) => char.charCodeAt(0)));
}

function bytesToBigInt(bytes: Uint8Array): bigint {
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  return value;
}

function bigIntTo32(value: bigint): Uint8Array {
  if (value < 0n || value >= 1n << 256n)
    throw new Error("value doesn't fit in 32 bytes");
  const out = new Uint8Array(32);
  for (let index = 31; index >= 0; index--) {
    out[index] = Number(value & 0xffn);
    value >>= 8n;
  }
  return out;
}

function i64le(value: bigint): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigInt64(0, value, true);
  return out;
}

function u64le(value: bigint): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, value, true);
  return out;
}

const addressEncoder = getAddressEncoder();
function addressBytes(value: Address): Uint8Array {
  return new Uint8Array(addressEncoder.encode(value));
}

function assertPasskey(key: Uint8Array): void {
  if (key.length !== PASSKEY_LEN || (key[0] !== 0x02 && key[0] !== 0x03)) {
    throw new Error("a pull key is a 33-byte compressed P-256 public key");
  }
}

// ---------------------------------------------------------------- keys

/** A P-256 point (x, y, 32 bytes each) as the program's 33-byte compressed key. */
export function compressPoint(x: Uint8Array, y: Uint8Array): Uint8Array {
  if (x.length !== 32 || y.length !== 32)
    throw new Error("P-256 coordinates are 32 bytes each");
  return concatBytes(Uint8Array.of(y[31] & 1 ? 0x03 : 0x02), x);
}

/** The public key a browser returns from `getPublicKey()` (SPKI, DER) as a compressed key. */
export function compressSpki(spki: Uint8Array): Uint8Array {
  if (
    spki.length !== P256_SPKI_PREFIX.length + 65 ||
    !startsWith(spki, P256_SPKI_PREFIX) ||
    spki[P256_SPKI_PREFIX.length] !== 0x04
  ) {
    throw new Error("not an uncompressed P-256 public key (SPKI)");
  }
  const point = P256_SPKI_PREFIX.length + 1;
  return compressPoint(
    spki.subarray(point, point + 32),
    spki.subarray(point + 32, point + 64)
  );
}

function modPow(base: bigint, exponent: bigint, modulus: bigint): bigint {
  let result = 1n;
  base %= modulus;
  while (exponent > 0n) {
    if (exponent & 1n) result = (result * base) % modulus;
    base = (base * base) % modulus;
    exponent >>= 1n;
  }
  return result;
}

/** A compressed key as the 65-byte uncompressed point (0x04 ‖ x ‖ y), e.g. for WebCrypto. */
export function decompressKey(key: Uint8Array): Uint8Array<ArrayBuffer> {
  assertPasskey(key);
  const x = bytesToBigInt(key.subarray(1));
  if (x >= P256_P) throw new Error("not a P-256 public key");
  const ySquared = (((x * x * x - 3n * x + P256_B) % P256_P) + P256_P) % P256_P;
  // p ≡ 3 (mod 4), so a square root is ySquared^((p + 1) / 4).
  let y = modPow(ySquared, (P256_P + 1n) / 4n, P256_P);
  if ((y * y) % P256_P !== ySquared) throw new Error("not a point on P-256");
  if ((y & 1n) !== BigInt(key[0] & 1)) y = P256_P - y;
  return freshBytes(
    concatBytes(Uint8Array.of(0x04), bigIntTo32(x), bigIntTo32(y))
  );
}

// ---------------------------------------------------------------- CBOR (for the COSE fallback)

type Cbor =
  | number
  | string
  | boolean
  | null
  | undefined
  | Uint8Array
  | Cbor[]
  | Map<Cbor, Cbor>;

/** The subset of CBOR WebAuthn uses (definite lengths only). Returns the value and where it ended. */
function decodeCbor(
  bytes: Uint8Array,
  offset = 0
): { value: Cbor; end: number } {
  let at = offset;
  const take = (length: number) => {
    if (at + length > bytes.length) throw new Error("CBOR data is truncated");
    const slice = bytes.subarray(at, at + length);
    at += length;
    return slice;
  };
  const initial = take(1)[0];
  const major = initial >> 5;
  const info = initial & 0x1f;
  let argument: number;
  if (info < 24) argument = info;
  else if (info === 24) argument = take(1)[0];
  else if (info === 25)
    argument = new DataView(take(2).slice().buffer).getUint16(0);
  else if (info === 26)
    argument = new DataView(take(4).slice().buffer).getUint32(0);
  else if (info === 27) {
    const big = new DataView(take(8).slice().buffer).getBigUint64(0);
    if (big > BigInt(Number.MAX_SAFE_INTEGER))
      throw new Error("CBOR integer too large");
    argument = Number(big);
  } else throw new Error("CBOR indefinite lengths aren't supported");

  switch (major) {
    case 0:
      return { value: argument, end: at };
    case 1:
      return { value: -1 - argument, end: at };
    case 2:
      return { value: take(argument).slice(), end: at };
    case 3:
      return { value: new TextDecoder().decode(take(argument)), end: at };
    case 4: {
      const items: Cbor[] = [];
      for (let index = 0; index < argument; index++) {
        const item = decodeCbor(bytes, at);
        items.push(item.value);
        at = item.end;
      }
      return { value: items, end: at };
    }
    case 5: {
      const map = new Map<Cbor, Cbor>();
      for (let index = 0; index < argument; index++) {
        const key = decodeCbor(bytes, at);
        const value = decodeCbor(bytes, key.end);
        map.set(key.value, value.value);
        at = value.end;
      }
      return { value: map, end: at };
    }
    case 7:
      if (argument === 20) return { value: false, end: at };
      if (argument === 21) return { value: true, end: at };
      if (argument === 22) return { value: null, end: at };
      if (argument === 23) return { value: undefined, end: at };
      throw new Error("unsupported CBOR simple value");
    default:
      throw new Error("unsupported CBOR type");
  }
}

/**
 * The new credential's key from authenticator data with attested credential
 * data (a COSE EC2 key, ES256 on P-256), as a compressed key.
 */
export function publicKeyFromAuthenticatorData(
  authData: Uint8Array
): Uint8Array {
  const credentialStart = AUTHENTICATOR_DATA_MIN + 16; // after the AAGUID
  if (
    authData.length < credentialStart + 2 ||
    !(authData[32] & FLAG_ATTESTED_CREDENTIAL)
  ) {
    throw new Error("the authenticator data holds no new credential");
  }
  const idLength =
    (authData[credentialStart] << 8) | authData[credentialStart + 1];
  const { value } = decodeCbor(authData, credentialStart + 2 + idLength);
  if (!(value instanceof Map))
    throw new Error("the credential's public key is not a COSE key");
  const x = value.get(-2);
  const y = value.get(-3);
  if (value.get(1) !== 2 || value.get(3) !== -7 || value.get(-1) !== 1) {
    throw new Error("the passkey is not ES256 on P-256");
  }
  if (!(x instanceof Uint8Array) || !(y instanceof Uint8Array)) {
    throw new Error("the COSE key has no coordinates");
  }
  return compressPoint(x, y);
}

/** Authenticator data's extension-data flag: CBOR extensions follow the rest. */
const FLAG_EXTENSION_DATA = 0x80;

/** What a new credential's authenticator data says, read whole (attestedCredential). */
export type AttestedCredential = {
  rpIdHash: Uint8Array;
  flags: number;
  credentialId: Uint8Array<ArrayBuffer>;
  /** Compressed P-256 key, 33 bytes; its point is checked to be on the curve. */
  publicKey: Uint8Array;
};

/**
 * The new credential in authenticator data with attested credential data,
 * checked whole for a server that registers it: the flag is set, the
 * credential id is 1 to 1023 bytes, the key is a COSE ES256 key on P-256
 * whose point is on the curve, and nothing but extensions (when their flag
 * says so) follows the key.
 */
export function attestedCredential(authData: Uint8Array): AttestedCredential {
  const credentialStart = AUTHENTICATOR_DATA_MIN + 16; // after the AAGUID
  if (authData.length < credentialStart + 2)
    throw new Error("the authenticator data is too short for a new credential");
  const flags = authData[32];
  if (!(flags & FLAG_ATTESTED_CREDENTIAL))
    throw new Error("the authenticator data holds no new credential");
  const idLength =
    (authData[credentialStart] << 8) | authData[credentialStart + 1];
  const idStart = credentialStart + 2;
  if (idLength < 1 || idLength > 1023 || idStart + idLength > authData.length)
    throw new Error("the credential id has a wrong length");
  const credentialId = freshBytes(
    authData.subarray(idStart, idStart + idLength)
  );
  const { value, end } = decodeCbor(authData, idStart + idLength);
  if (!(value instanceof Map))
    throw new Error("the credential's public key is not a COSE key");
  if (value.get(1) !== 2 || value.get(3) !== -7 || value.get(-1) !== 1)
    throw new Error("the passkey is not ES256 on P-256");
  const x = value.get(-2);
  const y = value.get(-3);
  if (
    !(x instanceof Uint8Array) ||
    !(y instanceof Uint8Array) ||
    x.length !== 32 ||
    y.length !== 32
  )
    throw new Error("the COSE key has no 32-byte coordinates");
  const publicKey = compressPoint(x, y);
  // decompressKey recomputes y from x and refuses a point off the curve.
  const point = decompressKey(publicKey);
  if (!bytesEqual(point.subarray(33), y))
    throw new Error("the COSE key is not a point on P-256");
  if (!(flags & FLAG_EXTENSION_DATA) && end !== authData.length)
    throw new Error("the authenticator data has trailing bytes");
  return {
    rpIdHash: authData.slice(0, 32),
    flags,
    credentialId,
    publicKey,
  };
}

/** The authenticator data inside a WebAuthn attestation object (any format; its statement isn't read). */
export function authenticatorDataOf(attestationObject: Uint8Array): Uint8Array {
  const { value, end } = decodeCbor(attestationObject);
  if (end !== attestationObject.length)
    throw new Error("the attestation object has trailing bytes");
  const authData = value instanceof Map ? value.get("authData") : undefined;
  if (!(authData instanceof Uint8Array))
    throw new Error("the attestation object has no authenticator data");
  const format = value instanceof Map ? value.get("fmt") : undefined;
  if (typeof format !== "string")
    throw new Error("the attestation object names no format");
  return authData;
}

/** Fallback for browsers without `getPublicKey()`: the key inside the attestation object. */
export function publicKeyFromAttestationObject(
  attestationObject: Uint8Array
): Uint8Array {
  const { value } = decodeCbor(attestationObject);
  const authData = value instanceof Map ? value.get("authData") : undefined;
  if (!(authData instanceof Uint8Array))
    throw new Error("the attestation object has no authenticator data");
  return publicKeyFromAuthenticatorData(authData);
}

// ---------------------------------------------------------------- signatures

/** WebAuthn's ES256 signature (ASN.1 DER) as the precompile's 64 bytes r‖s, with S made low. */
export function derToLowS(der: Uint8Array): Uint8Array {
  let at = 0;
  const byte = () => {
    if (at >= der.length) throw new Error("the DER signature is truncated");
    return der[at++];
  };
  const length = () => {
    const first = byte();
    if (first < 0x80) return first;
    if (first === 0x81) return byte();
    throw new Error("unexpected DER length");
  };
  if (byte() !== 0x30) throw new Error("the signature is not a DER sequence");
  const sequenceEnd = length() + at;
  if (sequenceEnd !== der.length)
    throw new Error("the DER signature has a wrong length");
  const integer = () => {
    if (byte() !== 0x02)
      throw new Error("the signature is not two DER integers");
    const size = length();
    if (size === 0 || at + size > der.length)
      throw new Error("the DER signature is truncated");
    const value = bytesToBigInt(der.subarray(at, at + size));
    at += size;
    return value;
  };
  const r = integer();
  const s = integer();
  if (at !== der.length)
    throw new Error("the DER signature has trailing bytes");
  if (r <= 0n || r >= P256_N || s <= 0n || s >= P256_N)
    throw new Error("the signature is out of range");
  return concatBytes(bigIntTo32(r), bigIntTo32(s > HALF_N ? P256_N - s : s));
}

/** What a WebAuthn authenticator signs: authenticatorData ‖ SHA-256(clientDataJSON). */
export function signedMessage(
  authenticatorData: Uint8Array,
  clientDataJSON: Uint8Array
): Uint8Array {
  return concatBytes(authenticatorData, sha256(clientDataJSON));
}

/** The program accepts only approvals with user presence and user verification. */
export function assertUserVerified(authenticatorData: Uint8Array): void {
  if (authenticatorData.length < AUTHENTICATOR_DATA_MIN)
    throw new Error("the authenticator data is too short");
  const flags = authenticatorData[32];
  if (!(flags & FLAG_USER_PRESENT) || !(flags & FLAG_USER_VERIFIED)) {
    throw new Error(
      "the passkey didn't verify the user (no PIN or biometric check)"
    );
  }
}

/** Checks a passkey signature with WebCrypto (the precompile's check, done early in the browser). */
export async function verifyPasskeySignature(
  key: Uint8Array,
  signature: Uint8Array,
  message: Uint8Array
): Promise<boolean> {
  const publicKey = await crypto.subtle.importKey(
    "raw",
    decompressKey(key),
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["verify"]
  );
  return crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    publicKey,
    freshBytes(signature),
    freshBytes(message)
  );
}

/** Which of `keys` made a signature: for approvals by a passkey whose key this browser didn't save. */
export async function findSigningKey(
  keys: readonly Uint8Array[],
  signature: Uint8Array,
  message: Uint8Array
): Promise<Uint8Array | null> {
  for (const key of keys) {
    if (await verifyPasskeySignature(key, signature, message)) return key;
  }
  return null;
}

// ---------------------------------------------------------------- client data

/**
 * The program's format code for an assertion's clientDataJSON over `challenge`
 * on `origin`: Standard or ChromeExtra for what browsers produce, otherwise the
 * bytes after the challenge (Raw), which must still name the origin first.
 *
 * An approval made while Bench's page was shown inside another site's frame
 * is refused here (FRAMED_APPROVAL_REFUSAL), as the program refuses it: its
 * client data says `"crossOrigin":true` right after the origin. So nothing
 * the program would refuse for that is sent.
 */
export function clientDataFormat(
  clientDataJSON: Uint8Array,
  challenge: Uint8Array,
  origin: string
): ClientDataArgs {
  const head = `${CLIENT_DATA_PREFIX}${base64url(challenge)}`;
  const standard = `${head}","origin":"${origin}","crossOrigin":false`;
  const json = new TextDecoder().decode(clientDataJSON);
  if (json === `${standard}}`) return { __kind: "Standard" };
  if (json === `${standard}${CHROME_EXTRA_MEMBER}}`)
    return { __kind: "ChromeExtra" };

  const prefix = utf8ToBytes(head);
  if (!startsWith(clientDataJSON, prefix)) {
    throw new Error(
      "the passkey's client data is not a webauthn.get over this challenge"
    );
  }
  const suffix = clientDataJSON.slice(prefix.length);
  const originPart = utf8ToBytes(`","origin":"${origin}"`);
  if (!startsWith(suffix, originPart) || suffix.length === originPart.length) {
    throw new Error(`the passkey's client data doesn't come from ${origin}`);
  }
  // The bytes right after the origin's closing quote, where the program
  // looks: a framed page's approval, whatever follows.
  if (
    startsWith(suffix.slice(originPart.length), utf8ToBytes(CROSS_ORIGIN_TRUE))
  )
    throw new Error(FRAMED_APPROVAL_REFUSAL);
  return { __kind: "Raw", fields: [suffix] };
}

// ---------------------------------------------------------------- challenges

/** `"bench-pullkey-v1" ‖ program id ‖ owner ‖ key ‖ expires_at`: a new key's proof, before hashing. */
export function pullKeyChallengePreimage(
  programId: Address,
  owner: Address,
  key: Uint8Array,
  expiresAt: bigint
): Uint8Array {
  assertPasskey(key);
  return concatBytes(
    utf8ToBytes(PULL_KEY_DOMAIN),
    addressBytes(programId),
    addressBytes(owner),
    key,
    i64le(expiresAt)
  );
}

/** The challenge a new passkey signs to prove it exists and its key is encoded right. */
export function pullKeyChallenge(
  programId: Address,
  owner: Address,
  key: Uint8Array,
  expiresAt: bigint
): Uint8Array {
  return sha256(pullKeyChallengePreimage(programId, owner, key, expiresAt));
}

/**
 * `"bench-keychange-v1" ‖ program id ‖ owner ‖ action ‖ key ‖ counter ‖ expires_at`:
 * a registered key's approval of one key change, before hashing. `key` is the
 * pending recovery key being cancelled.
 */
export function keyChangeChallengePreimage(
  programId: Address,
  owner: Address,
  action: KeyChangeAction,
  key: Uint8Array,
  counter: bigint,
  expiresAt: bigint
): Uint8Array {
  assertPasskey(key);
  return concatBytes(
    utf8ToBytes(KEY_CHANGE_DOMAIN),
    addressBytes(programId),
    addressBytes(owner),
    Uint8Array.of(action),
    key,
    u64le(counter),
    i64le(expiresAt)
  );
}

/** The challenge a registered passkey signs to approve one key change. */
export function keyChangeChallenge(
  programId: Address,
  owner: Address,
  action: KeyChangeAction,
  key: Uint8Array,
  counter: bigint,
  expiresAt: bigint
): Uint8Array {
  return sha256(
    keyChangeChallengePreimage(
      programId,
      owner,
      action,
      key,
      counter,
      expiresAt
    )
  );
}

/**
 * `"bench-pull-v1" ‖ program id ‖ mint ‖ counter ‖ expires_at`: a registered
 * key's approval of one pull of the token `mint`, before hashing
 * (docs/creator-withdrawal-model.md, Pull without warning 1). `counter` is the
 * owner's pull-keys counter as the chain has it now: every pull and every key
 * change increases it, so an approval works once.
 */
export function pullChallengePreimage(
  programId: Address,
  mint: Address,
  counter: bigint,
  expiresAt: bigint
): Uint8Array {
  return concatBytes(
    utf8ToBytes(PULL_DOMAIN),
    addressBytes(programId),
    addressBytes(mint),
    u64le(counter),
    i64le(expiresAt)
  );
}

/** The challenge a registered passkey signs to approve one pull. */
export function pullChallenge(
  programId: Address,
  mint: Address,
  counter: bigint,
  expiresAt: bigint
): Uint8Array {
  return sha256(pullChallengePreimage(programId, mint, counter, expiresAt));
}

/**
 * Unix seconds an approval made at `now` (Unix seconds) expires at:
 * APPROVAL_LIFETIME later.
 *
 * Bench's pages pass the chain's clock, the Clock sysvar as their own reads
 * of the chain found it: the program holds the expiry to that clock, and a
 * device's own may be minutes away from it, which would make an approval
 * expire before it lands or last longer than the program allows. The
 * device's clock is only the default, for tests and scripts on a cluster
 * whose clock keeps the wall clock's time.
 */
export function approvalExpiry(
  now: bigint = BigInt(Math.floor(Date.now() / 1000))
): bigint {
  return now + BigInt(APPROVAL_LIFETIME);
}

/**
 * How far the chain's clock, as the browser's RPC answers it, may be ahead
 * of this device's for a passkey approval to be made, in seconds (the
 * verification round's N-20).
 */
export const CLOCK_TOLERANCE = 90;

/**
 * What a passkey approval's expiry counts from (`approvalExpiry`), given the
 * chain's clock as the browser's RPC answers it and this device's, both Unix
 * seconds: the earlier of the two. The program holds the expiry to the
 * chain's clock, so a device ahead of it changes nothing, and a clock the
 * RPC answers ahead can't make an approval last past its four minutes,
 * which could otherwise land minutes later (N-20). null when the chain's
 * clock is more than CLOCK_TOLERANCE ahead of the device's: then this
 * device's clock is behind, and an approval counted from it would run out
 * before it lands, or the RPC answers a clock ahead. No approval should be
 * made then.
 */
export function approvalStart(
  chainTime: bigint,
  deviceTime: bigint
): bigint | null {
  if (chainTime > deviceTime + BigInt(CLOCK_TOLERANCE)) return null;
  return chainTime < deviceTime ? chainTime : deviceTime;
}

// ---------------------------------------------------------------- secp256r1 instruction

/** One passkey signature as the precompile checks it. */
export type PasskeySignature = {
  /** Compressed P-256 key, 33 bytes. */
  publicKey: Uint8Array;
  /** r‖s, 64 bytes, low-S. */
  signature: Uint8Array;
  /** authenticatorData ‖ SHA-256(clientDataJSON). */
  message: Uint8Array;
};

/** Offsets' instruction index meaning "this instruction". */
const THIS_INSTRUCTION = 0xffff;
const SIGNATURE_OFFSET = 2 + 14; // header, then one offsets struct
const PUBLIC_KEY_OFFSET = SIGNATURE_OFFSET + 64;
const MESSAGE_OFFSET = PUBLIC_KEY_OFFSET + PASSKEY_LEN;

/**
 * The secp256r1 precompile's data for exactly one signature whose signature,
 * public key and message all sit inside the instruction, as the program requires.
 */
export function secp256r1InstructionData({
  publicKey,
  signature,
  message,
}: PasskeySignature): Uint8Array<ArrayBuffer> {
  assertPasskey(publicKey);
  if (signature.length !== 64)
    throw new Error("the precompile takes a 64-byte r‖s signature");
  if (MESSAGE_OFFSET + message.length > 0xffff)
    throw new Error("the signed message is too long");
  const data = new Uint8Array(MESSAGE_OFFSET + message.length);
  const view = new DataView(data.buffer);
  data[0] = 1; // number of signatures
  data[1] = 0; // padding
  view.setUint16(2, SIGNATURE_OFFSET, true);
  view.setUint16(4, THIS_INSTRUCTION, true);
  view.setUint16(6, PUBLIC_KEY_OFFSET, true);
  view.setUint16(8, THIS_INSTRUCTION, true);
  view.setUint16(10, MESSAGE_OFFSET, true);
  view.setUint16(12, message.length, true);
  view.setUint16(14, THIS_INSTRUCTION, true);
  data.set(signature, SIGNATURE_OFFSET);
  data.set(publicKey, PUBLIC_KEY_OFFSET);
  data.set(message, MESSAGE_OFFSET);
  return data;
}

export function getSecp256r1Instruction(
  signature: PasskeySignature
): Instruction<typeof SECP256R1_PROGRAM_ADDRESS> {
  return {
    programAddress: SECP256R1_PROGRAM_ADDRESS,
    accounts: [],
    data: secp256r1InstructionData(signature),
  };
}

// ---------------------------------------------------------------- approvals

/** A WebAuthn assertion as the browser returns it. */
export type AssertionParts = {
  authenticatorData: Uint8Array;
  clientDataJSON: Uint8Array;
  /** ASN.1 DER, as WebAuthn returns ES256 signatures. */
  signatureDer: Uint8Array;
};

/** A passkey signature in both forms the program reads: the secp256r1 check and the approval argument. */
export type SignedPasskeyApproval = {
  signature: PasskeySignature;
  approval: PasskeyApprovalArgs;
};

/**
 * Turns an assertion by `publicKey` over `challenge` into what a transaction
 * carries. Refuses assertions the program would refuse, so the member gets the
 * reason before anything is sent.
 */
export function toSignedApproval(input: {
  publicKey: Uint8Array;
  assertion: AssertionParts;
  challenge: Uint8Array;
  origin: string;
  expiresAt: bigint;
}): SignedPasskeyApproval {
  const { publicKey, assertion, challenge, origin, expiresAt } = input;
  assertPasskey(publicKey);
  assertUserVerified(assertion.authenticatorData);
  return {
    signature: {
      publicKey,
      signature: derToLowS(assertion.signatureDer),
      message: signedMessage(
        assertion.authenticatorData,
        assertion.clientDataJSON
      ),
    },
    approval: {
      expiresAt,
      clientData: clientDataFormat(assertion.clientDataJSON, challenge, origin),
    },
  };
}

/** Whether two keys are the same (keys from the chain and from the browser). */
export function sameKey(a: Uint8Array, b: Uint8Array): boolean {
  return bytesEqual(a, b);
}

// ---------------------------------------------------------------- Bench's approval of a key

/**
 * What Bench's approval of a pull key names (docs/connections-and-approvals.md,
 * Wallet authority 2 and 4; anchor/programs/bench/src/approval.rs:
 * key_approval_message). The owner's first key (`register_pull_key`) and a
 * replacement of their keys (`start_pull_key_recovery`) need it since
 * 2026-11-26: Bench's backend signs one only for one of the member's
 * sign-in passkeys, so the wallet's signature alone, such as one from a
 * copied signing session, gives nobody a pull key.
 */
export type KeyApprovalTerms = {
  programId: Address;
  /** The owner of the keys: the member's own wallet. */
  owner: Address;
  /** The key approved, compressed (33 bytes). */
  key: Uint8Array;
  step: KeyApprovalStep;
  /** Unix seconds, on the chain's clock: valid until then. */
  expiresAt: bigint;
};

const KEY_APPROVAL_DOMAIN_BYTES = utf8ToBytes(KEY_APPROVAL_DOMAIN);
/** Where each part of a key approval sits. */
const KEY_APPROVAL_PROGRAM_AT = KEY_APPROVAL_DOMAIN_BYTES.length;
const KEY_APPROVAL_OWNER_AT = KEY_APPROVAL_PROGRAM_AT + 32;
const KEY_APPROVAL_KEY_AT = KEY_APPROVAL_OWNER_AT + 32;
const KEY_APPROVAL_STEP_AT = KEY_APPROVAL_KEY_AT + PASSKEY_LEN;
const KEY_APPROVAL_EXPIRY_AT = KEY_APPROVAL_STEP_AT + 1;
const I64_MIN = -(2n ** 63n);
const I64_MAX = 2n ** 63n - 1n;

const isKeyApprovalStep = (value: number): value is KeyApprovalStep =>
  value === KeyApprovalStep.FirstKey || value === KeyApprovalStep.Replacement;

/**
 * `"bench-keyapproval-v1" ‖ program id ‖ owner ‖ key ‖ step ‖ expires_at`
 * (`expires_at` an i64, little-endian): the 126 bytes Bench's approval key
 * signs, and that the program reads from the Ed25519 instruction directly
 * before the new key's proof.
 */
export function keyApprovalMessage(terms: KeyApprovalTerms): Uint8Array {
  const { key, step, expiresAt } = terms;
  assertPasskey(key);
  if (!isKeyApprovalStep(step))
    throw new Error("a key approval is for the first key or a replacement");
  if (
    typeof expiresAt !== "bigint" ||
    expiresAt < I64_MIN ||
    expiresAt > I64_MAX
  )
    throw new Error("expiresAt must be an i64 (bigint)");
  const message = concatBytes(
    KEY_APPROVAL_DOMAIN_BYTES,
    addressBytes(terms.programId),
    addressBytes(terms.owner),
    key,
    Uint8Array.of(step),
    i64le(expiresAt)
  );
  if (message.length !== KEY_APPROVAL_MESSAGE_LENGTH)
    throw new Error("a key approval's message is 126 bytes");
  return message;
}

/**
 * The terms a key approval's message names, read as the program reads them
 * (approval.rs: check_key_approval_message); null for anything that isn't a
 * key approval of either step: another length or domain (a deposit's
 * approval included), or a step the program knows none of.
 */
export function readKeyApprovalMessage(
  message: ReadonlyUint8Array
): KeyApprovalTerms | null {
  if (message.length !== KEY_APPROVAL_MESSAGE_LENGTH) return null;
  if (!KEY_APPROVAL_DOMAIN_BYTES.every((byte, i) => message[i] === byte))
    return null;
  const step = message[KEY_APPROVAL_STEP_AT];
  if (!isKeyApprovalStep(step)) return null;
  const bytes = Uint8Array.from(message);
  const decoder = getAddressDecoder();
  return {
    programId: decoder.decode(
      bytes.subarray(KEY_APPROVAL_PROGRAM_AT, KEY_APPROVAL_OWNER_AT)
    ),
    owner: decoder.decode(
      bytes.subarray(KEY_APPROVAL_OWNER_AT, KEY_APPROVAL_KEY_AT)
    ),
    key: bytes.slice(KEY_APPROVAL_KEY_AT, KEY_APPROVAL_STEP_AT),
    step,
    expiresAt: new DataView(bytes.buffer).getBigInt64(
      KEY_APPROVAL_EXPIRY_AT,
      true
    ),
  };
}
