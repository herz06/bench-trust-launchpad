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
 * Seals what `trust_levels` keeps of a trusted-sale order (migration 0016;
 * trust-levels.ts): its trust level, the secret its seal was made with, and
 * what the member typed in the level field. The seal on the chain hides the
 * level from everyone; this keeps it hidden from whoever reads the database
 * alone (docs/connections-and-approvals.md, Storage rule 6).
 *
 * AES-256-GCM under its own subkey of WALLET_ENCRYPTION_KEY (HKDF, label
 * `bench-trust-level-v1`), as passkey-crypto.ts seals its values; that key
 * is wallet-crypto.ts's, which stays as phase 1 left it. Each sealed value is
 * bound to its order, the mint and the seal: one copied onto another row
 * doesn't open. The plain text is always `PLAIN_LENGTH` bytes, so the length
 * of what is stored says nothing about the level or about what was typed.
 *
 * Losing the key would lose every stored level: Bench couldn't reveal the
 * orders of a sale still open, and those its members don't reveal themselves
 * by the deadline would be refunded in full.
 */

const VERSION = "v1";
const LABEL = "bench-trust-level-v1";
/** AES-GCM's whole tag: a shorter one is never taken (the second review's H-20, T16). */
const TAG_LENGTH = 16;
/** The nonce each value is sealed with. */
const IV_LENGTH = 12;
/** The plain text of every sealed level, padded with spaces to this many bytes. */
export const PLAIN_LENGTH = 256;
/** The largest u64: a level is one, `NO_LIMIT` (app/lib/trusted-sale/seal.ts) the largest. */
const U64_MAX = (1n << 64n) - 1n;

/**
 * What the member typed in the level field and the unit it was in, kept so
 * their own view shows it as typed. Dollars become SOL when the order is
 * sealed, at the page's rate, so the text is the member's, never a figure
 * Bench works with.
 */
export type TypedLevel = { text: string; unit: "usd" | "sol" };

/** An order's level as `trust_levels` keeps it. */
export type SealedLevel = {
  /** Lamports; `NO_LIMIT` for an order without one. */
  level: bigint;
  /** The 32 bytes the seal was made with. */
  secret: Uint8Array;
  typed: TypedLevel | null;
};

/** The most a typed level may be, with any spaces around it. */
export const TYPED_TEXT_MAX = 64;
/** An amount as the deposit box reads one (app/lib/trade/amounts.ts): digits, with at most one point. */
const TYPED_AMOUNT = /^(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)$/;

/**
 * What was typed, as it is kept: the amount without the spaces around it, in
 * its unit. Null if it isn't an amount the level field takes (a comma, a
 * sign, another unit, more than `TYPED_TEXT_MAX` characters).
 */
export function typedLevelOf(value: {
  text: unknown;
  unit: unknown;
}): TypedLevel | null {
  const { text, unit } = value;
  if (typeof text !== "string" || text.length > TYPED_TEXT_MAX) return null;
  if (unit !== "usd" && unit !== "sol") return null;
  const amount = text.trim();
  if (!TYPED_AMOUNT.test(amount)) return null;
  return { text: amount, unit };
}

function masterKey(): Buffer {
  if (serverEnv.WALLET_ENCRYPTION_KEY)
    return Buffer.from(serverEnv.WALLET_ENCRYPTION_KEY, "base64");
  // Only reachable with dev mocks: env.ts requires the key everywhere else.
  if (serverEnv.DEV_MOCKS)
    return createHash("sha256").update("bench-dev-only-wallet-key").digest();
  throw new Error("WALLET_ENCRYPTION_KEY is not set");
}

/** This module's own subkey: none of the other sealed values' (wallets, passkeys, sign-in steps). */
function subkey(): Buffer {
  return Buffer.from(
    hkdfSync("sha256", masterKey(), Buffer.alloc(0), LABEL, 32)
  );
}

/** What binds a sealed level to its row: the order's mint and seal. */
function contextOf(order: { mint: string; seal: string }): Buffer {
  if (!/^[0-9a-f]{64}$/.test(order.seal))
    throw new Error("A seal is 64 lower-case hex digits");
  return Buffer.from(`trust-level:${order.mint}:${order.seal}`);
}

const SECRET_HEX = /^[0-9a-f]{64}$/;
const LEVEL_DECIMAL = /^(?:0|[1-9][0-9]{0,19})$/;

/** The level's plain text: its JSON, padded with spaces to `PLAIN_LENGTH` bytes. */
function plainOf(value: SealedLevel): Buffer {
  if (
    typeof value.level !== "bigint" ||
    value.level < 0n ||
    value.level > U64_MAX
  )
    throw new Error("A trust level is a u64 of lamports");
  if (!(value.secret instanceof Uint8Array) || value.secret.length !== 32)
    throw new Error("A secret is 32 bytes");
  let typed: TypedLevel | null = null;
  if (value.typed !== null) {
    typed = typedLevelOf(value.typed);
    if (!typed || typed.text !== value.typed.text)
      throw new Error("Not a level as the level field takes one");
  }
  const json = Buffer.from(
    JSON.stringify({
      level: value.level.toString(),
      secret: Buffer.from(value.secret).toString("hex"),
      typed,
    }),
    "utf8"
  );
  // At most 205 bytes: the longest level, the secret and 64 typed characters.
  if (json.length > PLAIN_LENGTH) throw new Error("A trust level is too long");
  return Buffer.concat([json, Buffer.alloc(PLAIN_LENGTH - json.length, " ")]);
}

/** The level back from its plain text; throws for anything `plainOf` doesn't write. */
function levelOf(plain: Buffer): SealedLevel {
  const invalid = () => new Error("Invalid sealed trust level");
  if (plain.length !== PLAIN_LENGTH) throw invalid();
  let parsed: unknown;
  try {
    parsed = JSON.parse(plain.toString("utf8"));
  } catch {
    throw invalid();
  }
  if (typeof parsed !== "object" || parsed === null) throw invalid();
  const { level, secret, typed, ...rest } = parsed as Record<string, unknown>;
  if (Object.keys(rest).length > 0) throw invalid();
  if (typeof level !== "string" || !LEVEL_DECIMAL.test(level)) throw invalid();
  if (BigInt(level) > U64_MAX) throw invalid();
  if (typeof secret !== "string" || !SECRET_HEX.test(secret)) throw invalid();
  let kept: TypedLevel | null = null;
  if (typed !== null) {
    if (typeof typed !== "object" || Array.isArray(typed)) throw invalid();
    const { text, unit, ...others } = typed as Record<string, unknown>;
    kept = typedLevelOf({ text, unit });
    if (!kept || kept.text !== text || Object.keys(others).length > 0)
      throw invalid();
  }
  return {
    level: BigInt(level),
    secret: new Uint8Array(Buffer.from(secret, "hex")),
    typed: kept,
  };
}

/**
 * An order's level, secret and typed text, sealed to its mint and its seal
 * (lower-case hex). Sealed afresh each time: the same level never reads the
 * same twice.
 */
export function sealTrustLevel(
  order: { mint: string; seal: string },
  value: SealedLevel
): string {
  const context = contextOf(order);
  const plain = plainOf(value);
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv("aes-256-gcm", subkey(), iv, {
    authTagLength: TAG_LENGTH,
  }).setAAD(context);
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return [VERSION, iv, cipher.getAuthTag(), body]
    .map((part) =>
      typeof part === "string" ? part : part.toString("base64url")
    )
    .join(".");
}

/**
 * Opens what `sealTrustLevel` sealed for this order. Throws if it was
 * changed, belongs to another order or was sealed under another key. The
 * error names no level, secret, mint or seal. Only the whole 16-byte tag is
 * taken: Node (24) still opens a value whose tag was cut to its first bytes
 * unless the length is pinned, and a 4-byte tag can be guessed.
 */
export function openTrustLevel(
  order: { mint: string; seal: string },
  sealed: string
): SealedLevel {
  const context = contextOf(order);
  const [version, iv, tag, body, ...rest] = sealed.split(".");
  if (version !== VERSION || !iv || !tag || !body || rest.length > 0)
    throw new Error("Invalid sealed trust level");
  const ivBytes = Buffer.from(iv, "base64url");
  const tagBytes = Buffer.from(tag, "base64url");
  if (ivBytes.length !== IV_LENGTH || tagBytes.length !== TAG_LENGTH)
    throw new Error("Invalid sealed trust level");
  let plain: Buffer;
  try {
    const decipher = createDecipheriv("aes-256-gcm", subkey(), ivBytes, {
      authTagLength: TAG_LENGTH,
    })
      .setAAD(context)
      .setAuthTag(tagBytes);
    plain = Buffer.concat([
      decipher.update(Buffer.from(body, "base64url")),
      decipher.final(),
    ]);
  } catch {
    throw new Error("Invalid sealed trust level");
  }
  return levelOf(plain);
}
