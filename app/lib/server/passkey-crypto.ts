import "server-only";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { serverEnv } from "./env";

/**
 * Seals what the passkey tables keep that mustn't be readable from the
 * database alone (docs/connections-and-approvals.md, Storage rule 6):
 *
 * - a sign-in passkey's public key: the same key can be the member's pull key
 *   on the wallet's public `pull_keys` account, so a plain key next to a
 *   member would link the member to their wallet;
 * - X's identity token during the step between X and the passkey: it is
 *   what opens the signing session.
 *
 * And it makes the stop page's challenges (`makeStopChallenge`), which are
 * kept nowhere: each carries its own expiry and a MAC under a subkey of its
 * own, so handing one out writes nothing.
 *
 * And it keys what the database keeps to recognise a secret it never holds
 * (`keyedHash`; the second review's H-31): a session's id (the hash of its
 * cookie's token), the MAC that binds a session's row to its member, its
 * expiry and the member's session epoch, and a mailed code's hash, each an
 * HMAC-SHA256 under a subkey of its own. A read of the database then
 * doesn't give a code (six digits fall to a million plain hashes), and a row
 * written into it without the key opens no session. Since migration 0019
 * (the verification round's N-04) the same holds for a sign-in step: its id
 * is its cookie token's keyed hash, and a confirmed code is a MAC over the
 * step and its confirmation; and for the member's confirmed address, which
 * codes go to: a MAC over the member, the address, when it was confirmed
 * and the address's epoch (the follow-up round's 02-1); and for the address
 * a code waits at, which only Bench writes with the code it mails there: a
 * MAC over the member, the address and when the code went out (the re-check
 * round's T-02-1-V1). A writer of the database without the key confirms no
 * code, points no code at an inbox of their own, and gets no address of
 * theirs shown or offered as one to send a code to; a notice, which carries
 * no code, can reach the address on file where none is proven.
 *
 * AES-256-GCM under subkeys of WALLET_ENCRYPTION_KEY, as wallet-crypto.ts
 * does (that file stays as phase 1 left it), each bound to its row: a sealed
 * value copied onto another row doesn't open. Losing the key would lose every
 * sign-in passkey (members would make new ones), as it loses the wallets'
 * lookup today.
 */

const VERSION = "v1";

function masterKey(): Buffer {
  if (serverEnv.WALLET_ENCRYPTION_KEY)
    return Buffer.from(serverEnv.WALLET_ENCRYPTION_KEY, "base64");
  // Only reachable with dev mocks: env.ts requires the key everywhere else.
  if (serverEnv.DEV_MOCKS)
    return createHash("sha256").update("bench-dev-only-wallet-key").digest();
  throw new Error("WALLET_ENCRYPTION_KEY is not set");
}

/** The keyed hashes' labels (`keyedHash`): one subkey each. */
export type HashLabel =
  | "bench-session-id-v1"
  /** A session row's MAC with the member's session epoch (since migration 0019; v1 had none). */
  | "bench-session-row-v2"
  | "bench-code-hash-v1"
  /** A sign-in step's id: its cookie token's keyed hash (since migration 0019). */
  | "bench-step-id-v1"
  /** A step's confirmed code: a MAC over the step and its confirmation (N-04). */
  | "bench-step-confirm-v1"
  /** A member's confirmed address: a MAC over the member, the address, when it was confirmed and its epoch (N-04, R-H-08; the follow-up round's 02-1). */
  | "bench-email-v1"
  /** The address a code waits at: a MAC over the member, the address and when the code went out (the re-check round's T-02-1-V1). */
  | "bench-pending-email-v1"
  /** The undo link of an address change, mailed to the address it replaced (R-H-08-V1). */
  | "bench-email-undo-v1";

/** Its own subkey per kind of value; none of them is wallet-crypto.ts's. */
function subkey(
  label:
    | "bench-passkey-key-v1"
    | "bench-sign-in-oidc-v1"
    | "bench-stop-challenge-v1"
    | HashLabel
) {
  return Buffer.from(
    hkdfSync("sha256", masterKey(), Buffer.alloc(0), label, 32)
  );
}

/** The kinds of value that are sealed: each has its own subkey. */
type SealLabel = "bench-passkey-key-v1" | "bench-sign-in-oidc-v1";

/** GCM's whole tag: a shorter one would be easier to forge, so none is taken. */
const TAG_BYTES = 16;

function seal(label: SealLabel, context: string, plain: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", subkey(label), iv).setAAD(
    Buffer.from(context)
  );
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return [VERSION, iv, cipher.getAuthTag(), body]
    .map((part) =>
      typeof part === "string" ? part : part.toString("base64url")
    )
    .join(".");
}

/**
 * Throws if the value was changed, belongs to another row or used another
 * key, and for a tag cut short: GCM would check only the bytes it is given.
 */
function open(label: SealLabel, context: string, sealed: string): Buffer {
  const [version, iv, tag, body, ...rest] = sealed.split(".");
  if (version !== VERSION || !iv || !tag || !body || rest.length > 0)
    throw new Error("Invalid sealed value");
  const tagBytes = Buffer.from(tag, "base64url");
  if (tagBytes.length !== TAG_BYTES) throw new Error("Invalid sealed value");
  const decipher = createDecipheriv(
    "aes-256-gcm",
    subkey(label),
    Buffer.from(iv, "base64url"),
    { authTagLength: TAG_BYTES }
  )
    .setAAD(Buffer.from(context))
    .setAuthTag(tagBytes);
  return Buffer.concat([
    decipher.update(Buffer.from(body, "base64url")),
    decipher.final(),
  ]);
}

const passkeyContext = (userId: string, credentialId: string) =>
  `passkey:${userId}:${credentialId}`;

/** A passkey's compressed key (33 bytes), sealed to its member and credential. */
export function sealPasskeyKey(
  userId: string,
  credentialId: string,
  publicKey: Uint8Array
): string {
  if (publicKey.length !== 33) throw new Error("a passkey's key is 33 bytes");
  return seal(
    "bench-passkey-key-v1",
    passkeyContext(userId, credentialId),
    Buffer.from(publicKey)
  );
}

export function openPasskeyKey(
  userId: string,
  credentialId: string,
  sealed: string
): Uint8Array {
  const key = open(
    "bench-passkey-key-v1",
    passkeyContext(userId, credentialId),
    sealed
  );
  if (key.length !== 33) throw new Error("Invalid sealed passkey key");
  return new Uint8Array(key);
}

const signInContext = (rowId: string, userId: string) =>
  `sign-in:${rowId}:${userId}`;

/** X's identity token, sealed to its sign-in step and member. */
export function sealSignInToken(
  rowId: string,
  userId: string,
  token: string
): string {
  return seal(
    "bench-sign-in-oidc-v1",
    signInContext(rowId, userId),
    Buffer.from(token, "utf8")
  );
}

export function openSignInToken(
  rowId: string,
  userId: string,
  sealed: string
): string {
  return open(
    "bench-sign-in-oidc-v1",
    signInContext(rowId, userId),
    sealed
  ).toString("utf8");
}

// ---------------------------------------------------------------- the stop page's challenges

/**
 * A stop page's challenge (32 bytes, as every challenge): when it runs out
 * (4 bytes, Unix seconds, big-endian), 12 random bytes, then the first 16
 * bytes of an HMAC-SHA256 of those 16 under the stop page's own subkey.
 * Nothing is stored when one is handed out: only Bench's server can make
 * one, and the stop records one once an answer over it verified, so that it
 * works once (passkey-flows.ts: stopFromPage).
 */
export const STOP_CHALLENGE_BYTES = 32;

function stopChallengeMac(head: Buffer): Buffer {
  return createHmac("sha256", subkey("bench-stop-challenge-v1"))
    .update(head)
    .digest()
    .subarray(0, 16);
}

/** A new stop challenge that runs out at `expiresAt` (to the second, rounded down). */
export function makeStopChallenge(expiresAt: Date): Uint8Array {
  const head = Buffer.alloc(16);
  head.writeUInt32BE(Math.floor(expiresAt.getTime() / 1000), 0);
  randomBytes(12).copy(head, 4);
  return new Uint8Array(Buffer.concat([head, stopChallengeMac(head)]));
}

/**
 * When a stop challenge runs out, if Bench's server made it; null for any
 * other bytes. Its MAC is compared in constant time.
 */
export function stopChallengeExpiry(challenge: Uint8Array): Date | null {
  if (challenge.length !== STOP_CHALLENGE_BYTES) return null;
  const bytes = Buffer.from(challenge);
  const head = bytes.subarray(0, 16);
  if (!timingSafeEqual(bytes.subarray(16), stopChallengeMac(head))) return null;
  return new Date(head.readUInt32BE(0) * 1000);
}

// ---------------------------------------------------------------- keyed hashes

/** What a keyed hash starts with: its form, so an older plain hash is told apart from it. */
export const KEYED_HASH_PREFIX = "k1.";

/**
 * A keyed hash of `value` as the database keeps it: `k1.` and the
 * HMAC-SHA256 of `value` under the label's own subkey, in base64url. The
 * same value always gives the same hash, so a row is found by it; without
 * the key, nobody can make one for a value of their choosing, nor find the
 * value from it.
 */
export function keyedHash(label: HashLabel, value: string): string {
  return (
    KEYED_HASH_PREFIX +
    createHmac("sha256", subkey(label))
      .update(value, "utf8")
      .digest("base64url")
  );
}

/** Whether two stored texts are the same, in the same time whatever they hold. */
export function sameText(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}
