import crypto from "crypto";
import { PublicKey, TransactionInstruction } from "@solana/web3.js";

/** Solana's secp256r1 (P-256) signature-verification precompile (SIMD-0075). */
export const SECP256R1_PROGRAM_ID = new PublicKey(
  "Secp256r1SigVerify1111111111111111111111111"
);

/** P-256 group order. The precompile only accepts low-S signatures (s <= n/2). */
const P256_N =
  0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const HALF_N = P256_N >> 1n;

/** Chrome sometimes appends this member to clientDataJSON, to discourage template matching. */
export const CHROME_EXTRA_MEMBER = `,"other_keys_can_be_added_here":"do not compare clientDataJSON against a template. See https://goo.gl/yabPex"`;

export const sha256 = (...parts: Uint8Array[]): Buffer => {
  const h = crypto.createHash("sha256");
  for (const p of parts) h.update(p);
  return h.digest();
};

export const base64url = (bytes: Uint8Array): string =>
  Buffer.from(bytes).toString("base64url");

const toBig = (b: Uint8Array) =>
  BigInt("0x" + (Buffer.from(b).toString("hex") || "0"));
const to32 = (x: bigint) =>
  Buffer.from(x.toString(16).padStart(64, "0"), "hex");
const lowS = (s: bigint) => (s > HALF_N ? P256_N - s : s);

const u64le = (x: bigint) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(x);
  return b;
};
const i64le = (x: bigint) => {
  const b = Buffer.alloc(8);
  b.writeBigInt64LE(x);
  return b;
};

/** WebAuthn's ES256 signature (ASN.1 DER) as the precompile's 64 bytes r‖s (big-endian), low-S. */
export function derToLowS(der: Uint8Array): Buffer {
  const d = Buffer.from(der);
  let i = 0;
  if (d[i++] !== 0x30) throw new Error("signature is not a DER sequence");
  if (d[i] & 0x80) i += 1 + (d[i] & 0x7f);
  else i += 1;
  const readInt = () => {
    if (d[i++] !== 0x02) throw new Error("signature is not two DER integers");
    const len = d[i++];
    const value = d.subarray(i, i + len);
    i += len;
    return toBig(value);
  };
  const r = readInt();
  const s = readInt();
  return Buffer.concat([to32(r), to32(lowS(s))]);
}

/** The same signature with the other S (s ↔ n − s): still valid ECDSA, but high-S if it was low. */
export function flipS(rs: Uint8Array): Buffer {
  const s = toBig(rs.subarray(32, 64));
  return Buffer.concat([Buffer.from(rs.subarray(0, 32)), to32(P256_N - s)]);
}

/** SubjectPublicKeyInfo (DER, from the browser's getPublicKey()) → 33-byte compressed P-256 key. */
export function compressSpki(spki: Uint8Array): Buffer {
  const jwk = crypto
    .createPublicKey({ key: Buffer.from(spki), format: "der", type: "spki" })
    .export({ format: "jwk" });
  if (jwk.crv !== "P-256" || !jwk.x || !jwk.y)
    throw new Error(`not a P-256 key (${jwk.crv})`);
  const x = Buffer.from(jwk.x, "base64url");
  const y = Buffer.from(jwk.y, "base64url");
  return Buffer.concat([Buffer.from([y[31] & 1 ? 0x03 : 0x02]), x]);
}

/** A WebAuthn assertion, with the signature already as r‖s low-S. */
export interface Assertion {
  publicKey: Buffer;
  authenticatorData: Buffer;
  clientDataJSON: Buffer;
  signature: Buffer;
}

/** What a WebAuthn authenticator signs: authenticatorData ‖ SHA-256(clientDataJSON). */
export const signedMessage = (a: Assertion): Buffer =>
  Buffer.concat([a.authenticatorData, sha256(a.clientDataJSON)]);

/**
 * secp256r1 check of one signature whose signature, public key and message sit
 * inside this instruction (instruction index 0xFFFF). `signatures` > 1 repeats
 * the same offsets (all valid, for a negative test); `instructionIndex` points
 * the offsets at an instruction by absolute index instead.
 */
export function secp256r1Instruction(
  sig: { publicKey: Buffer; signature: Buffer; message: Buffer },
  opts: { signatures?: number; instructionIndex?: number } = {}
): TransactionInstruction {
  const count = opts.signatures ?? 1;
  const index = opts.instructionIndex ?? 0xffff;
  const sigOffset = 2 + 14 * count;
  const keyOffset = sigOffset + 64;
  const msgOffset = keyOffset + 33;
  const data = Buffer.alloc(msgOffset + sig.message.length);
  data[0] = count;
  data[1] = 0;
  for (let n = 0; n < count; n++) {
    const at = 2 + 14 * n;
    data.writeUInt16LE(sigOffset, at);
    data.writeUInt16LE(index, at + 2);
    data.writeUInt16LE(keyOffset, at + 4);
    data.writeUInt16LE(index, at + 6);
    data.writeUInt16LE(msgOffset, at + 8);
    data.writeUInt16LE(sig.message.length, at + 10);
    data.writeUInt16LE(index, at + 12);
  }
  sig.signature.copy(data, sigOffset);
  sig.publicKey.copy(data, keyOffset);
  sig.message.copy(data, msgOffset);
  return new TransactionInstruction({
    programId: SECP256R1_PROGRAM_ID,
    keys: [],
    data,
  });
}

/** The origin passkey approvals must come from: the test program's PASSKEY_ORIGIN (Bench's site in production). */
export const PASSKEY_ORIGIN = "http://localhost:8787";

/**
 * How clientDataJSON looked, as the program's `ClientData`: a format code for
 * the serializations browsers produce, the bytes only for anything else.
 */
export type ClientData =
  | { kind: "standard" }
  | { kind: "chromeExtra" }
  | { kind: "raw"; suffix: Buffer };

/** The format code for an assertion's clientDataJSON over `challenge`. */
export function clientDataFor(
  clientDataJSON: Buffer,
  challenge: Buffer,
  origin = PASSKEY_ORIGIN
): ClientData {
  const standard = `{"type":"webauthn.get","challenge":"${base64url(challenge)}","origin":"${origin}","crossOrigin":false`;
  const json = clientDataJSON.toString("utf8");
  if (json === `${standard}}`) return { kind: "standard" };
  if (json === `${standard}${CHROME_EXTRA_MEMBER}}`)
    return { kind: "chromeExtra" };
  return { kind: "raw", suffix: clientDataSuffix(clientDataJSON, challenge) };
}

/** Borsh encoding of `ClientData`: variant byte, then (Raw only) the u32 length and bytes. */
export function encodeClientData(c: ClientData): Buffer {
  if (c.kind === "standard") return Buffer.from([0]);
  if (c.kind === "chromeExtra") return Buffer.from([1]);
  const len = Buffer.alloc(4);
  len.writeUInt32LE(c.suffix.length);
  return Buffer.concat([Buffer.from([2]), len, c.suffix]);
}

/** clientDataJSON from the challenge's closing quote on: what the Raw format sends. */
export function clientDataSuffix(
  clientDataJSON: Buffer,
  challenge: Buffer
): Buffer {
  const prefix = Buffer.from(
    `{"type":"webauthn.get","challenge":"${base64url(challenge)}`
  );
  if (!clientDataJSON.subarray(0, prefix.length).equals(prefix)) {
    throw new Error(
      `clientDataJSON doesn't start with the expected type and challenge: ${clientDataJSON.toString().slice(0, 80)}`
    );
  }
  return clientDataJSON.subarray(prefix.length);
}

/** SHA-256("bench-pull-v1" ‖ program id ‖ mint ‖ pull counter ‖ expires_at), as in the program. */
export const pullChallenge = (
  programId: PublicKey,
  mint: PublicKey,
  counter: bigint,
  expiresAt: bigint
): Buffer =>
  sha256(
    Buffer.from("bench-pull-v1"),
    programId.toBuffer(),
    mint.toBuffer(),
    u64le(counter),
    i64le(expiresAt)
  );

/** SHA-256("bench-pullkey-v1" ‖ program id ‖ owner ‖ key ‖ expires_at), as in the program. */
export const pullKeyChallenge = (
  programId: PublicKey,
  owner: PublicKey,
  key: Buffer,
  expiresAt: bigint
): Buffer =>
  sha256(
    Buffer.from("bench-pullkey-v1"),
    programId.toBuffer(),
    owner.toBuffer(),
    key,
    i64le(expiresAt)
  );

/** A software P-256 "authenticator" producing WebAuthn-shaped assertions. Tests only. */
export class SoftwarePasskey {
  private readonly key: crypto.KeyObject;
  readonly publicKey: Buffer;

  constructor() {
    const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", {
      namedCurve: "prime256v1",
    });
    this.key = privateKey;
    this.publicKey = compressSpki(
      publicKey.export({ format: "der", type: "spki" })
    );
  }

  /** ECDSA P-256 / SHA-256 over `message`, as r‖s low-S. */
  sign(message: Buffer): Buffer {
    const rs = crypto.sign("sha256", message, {
      key: this.key,
      dsaEncoding: "ieee-p1363",
    });
    return Buffer.concat([
      rs.subarray(0, 32),
      to32(lowS(toBig(rs.subarray(32)))),
    ]);
  }

  /**
   * A WebAuthn-shaped assertion over `challenge` (flags 0x05 = user present +
   * verified by default). `extraMember` adds Chrome's extra member; `extra`
   * adds any other text before the closing brace (a format only Raw covers).
   */
  assert(
    challenge: Buffer,
    opts: {
      flags?: number;
      origin?: string;
      rpId?: string;
      extraMember?: boolean;
      extra?: string;
    } = {}
  ): Assertion {
    const authenticatorData = Buffer.concat([
      sha256(Buffer.from(opts.rpId ?? "localhost")),
      Buffer.from([opts.flags ?? 0x05]),
      Buffer.alloc(4),
    ]);
    const clientDataJSON = Buffer.from(
      `{"type":"webauthn.get","challenge":"${base64url(challenge)}","origin":"${opts.origin ?? PASSKEY_ORIGIN}","crossOrigin":false${opts.extraMember ? CHROME_EXTRA_MEMBER : ""}${opts.extra ?? ""}}`
    );
    const assertion: Assertion = {
      publicKey: this.publicKey,
      authenticatorData,
      clientDataJSON,
      signature: Buffer.alloc(64),
    };
    assertion.signature = this.sign(signedMessage(assertion));
    return assertion;
  }
}
