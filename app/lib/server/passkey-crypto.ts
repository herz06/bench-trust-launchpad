import "server-only";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  hkdfSync,
  randomBytes,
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

/** Its own subkey per kind of value; none of them is wallet-crypto.ts's. */
function subkey(label: "bench-passkey-key-v1" | "bench-sign-in-oidc-v1") {
  return Buffer.from(
    hkdfSync("sha256", masterKey(), Buffer.alloc(0), label, 32)
  );
}

function seal(
  label: Parameters<typeof subkey>[0],
  context: string,
  plain: Buffer
): string {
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

/** Throws if the value was changed, belongs to another row or used another key. */
function open(
  label: Parameters<typeof subkey>[0],
  context: string,
  sealed: string
): Buffer {
  const [version, iv, tag, body, ...rest] = sealed.split(".");
  if (version !== VERSION || !iv || !tag || !body || rest.length > 0)
    throw new Error("Invalid sealed value");
  const decipher = createDecipheriv(
    "aes-256-gcm",
    subkey(label),
    Buffer.from(iv, "base64url")
  )
    .setAAD(Buffer.from(context))
    .setAuthTag(Buffer.from(tag, "base64url"));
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
