/**
 * A trusted-sale order's hidden trust level (docs/creator-withdrawal-model.md,
 * Presale and launch; step 15): the biggest the sale may grow while its
 * buyer still buys, in lamports, `NO_LIMIT` for none.
 *
 * A deposit puts only the level's seal on the chain, in the ticket:
 *
 *   SHA-256("bench-trust-level-v1" ‖ mint ‖ depositor ‖ level (u64 LE) ‖ secret)
 *
 * (the program's `fill::seal_of`). The level and the secret go to Bench's
 * server, which reveals every order right after the close; whoever holds
 * them can reveal the order too, and nobody can reveal another level.
 *
 * The secret comes from the member's own wallet: its signature of a fixed
 * transaction for the token and the sale's round (`secretTransaction`),
 * hashed. Ed25519 signatures are deterministic, so the wallet can always
 * derive it again, without Bench. The transaction carries only a memo and
 * an all-zero blockhash, which no validator accepts, so it can never land;
 * signing it stays within the member's signing-only session, which signs
 * transactions and nothing else (app/lib/server/session-profile.ts).
 *
 * The round (the second review's H-24): a close reveals every order's level
 * and secret on the chain, and a close whose launch then lapses reopens the
 * sale. With one secret per wallet and token for good, each level sealed
 * after that could be found from its seal by trying levels. So since v2 the
 * memo names the round too, `"bench-trust-secret-v2:<mint>:<round>"`: when
 * the sale last reopened (`saleRoundOf`), 0 for a sale that never did. A
 * v1 secret (`"bench-trust-secret-v1:<mint>"`) is still read, for the
 * orders sealed with one before.
 *
 * No server-only code: the server checks the same seal the browser makes.
 */
import {
  appendTransactionMessageInstructions,
  compileTransaction,
  createNoopSigner,
  createTransactionMessage,
  getAddressEncoder,
  getTransactionDecoder,
  getTransactionEncoder,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Blockhash,
  type ReadonlyUint8Array,
} from "@solana/kit";
import { CLOSE_LAPSE, SalePhase } from "../../generated/bench";
import { MEMO_PROGRAM_ADDRESS } from "../dlmm/program";

/** Domain of an order's seal. */
export const SEAL_DOMAIN = "bench-trust-level-v1";
/** Domain of the memo a wallet signs, and of the hash of that signature: v1, the token alone. */
export const SECRET_DOMAIN = "bench-trust-secret-v1";
/** v2's: the token and the sale's round (H-24). */
export const SECRET_DOMAIN_V2 = "bench-trust-secret-v2";

/**
 * Which secret a wallet signs for: v2 for the sale's round (`saleRoundOf`),
 * which every new order is sealed with; v1, the token alone, only to read
 * an order sealed before v2.
 */
export type SecretKind = { version: 1 } | { version: 2; round: bigint };

/**
 * The round of a trusted sale an order's secret is for (H-24): when the sale
 * last reopened after a close that lapsed, 0 for one that never did. A sale
 * the program still stores as closed reopened at `closedAt + CLOSE_LAPSE`:
 * a deposit into it settles the lapse first and writes that as
 * `reopened_at` (the program's `settle_lapse`).
 */
export function saleRoundOf(state: {
  phase: number;
  closedAt: bigint;
  reopenedAt: bigint;
}): bigint {
  return state.phase === SalePhase.Closed
    ? state.closedAt + CLOSE_LAPSE
    : state.reopenedAt;
}

/** The memo's text, and the domain its signature is hashed under. */
function secretTerms(
  mint: Address,
  kind: SecretKind
): { memo: string; domain: string } {
  if (kind.version === 1)
    return { memo: `${SECRET_DOMAIN}:${mint}`, domain: SECRET_DOMAIN };
  if (kind.round < 0n) throw new Error("A round is a time, not below 0");
  return {
    memo: `${SECRET_DOMAIN_V2}:${mint}:${kind.round}`,
    domain: SECRET_DOMAIN_V2,
  };
}
/** The level of an order without a limit: the largest u64. */
export const NO_LIMIT = (1n << 64n) - 1n;
/** The smallest level Bench seals: 0.001 SOL, as the smallest deposit. */
export const MIN_LEVEL_LAMPORTS = 1_000_000n;
/** A blockhash no validator ever issued: 32 zero bytes. */
const NEVER_A_BLOCKHASH = "11111111111111111111111111111111" as Blockhash;

const utf8 = (text: string) => new TextEncoder().encode(text);

function u64le(value: bigint): Uint8Array {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, value, true);
  return bytes;
}

function concat(parts: readonly ReadonlyUint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

async function sha256(bytes: ReadonlyUint8Array): Promise<Uint8Array> {
  return new Uint8Array(
    await crypto.subtle.digest("SHA-256", new Uint8Array(bytes))
  );
}

/** Whether `level` is one Bench seals: `NO_LIMIT`, or at least 0.001 SOL. */
export function isSealableLevel(level: bigint): boolean {
  return (
    level === NO_LIMIT || (level >= MIN_LEVEL_LAMPORTS && level < NO_LIMIT)
  );
}

/** The seal of `depositor`'s order in `mint`'s trusted sale. */
export async function sealOf(
  mint: Address,
  depositor: Address,
  level: bigint,
  secret: ReadonlyUint8Array
): Promise<Uint8Array> {
  if (level < 0n || level > NO_LIMIT)
    throw new Error("A trust level is a u64 of lamports");
  if (secret.length !== 32) throw new Error("A secret is 32 bytes");
  const encoder = getAddressEncoder();
  return sha256(
    concat([
      utf8(SEAL_DOMAIN),
      encoder.encode(mint),
      encoder.encode(depositor),
      u64le(level),
      secret,
    ])
  );
}

/**
 * The transaction `wallet` signs to derive its `kind` of secret for `mint`:
 * a memo of `"bench-trust-secret-v2:<mint>:<round>"` (v1:
 * `"bench-trust-secret-v1:<mint>"`), paid by the wallet, on a blockhash
 * that makes it impossible to land. Unsigned, in wire format.
 */
export function secretTransaction(
  mint: Address,
  wallet: Address,
  kind: SecretKind
): Uint8Array {
  const memo = {
    programAddress: MEMO_PROGRAM_ADDRESS,
    accounts: [],
    data: utf8(secretTerms(mint, kind).memo),
  };
  const message = pipe(
    createTransactionMessage({ version: 1 }),
    (m) => setTransactionMessageFeePayerSigner(createNoopSigner(wallet), m),
    (m) =>
      setTransactionMessageLifetimeUsingBlockhash(
        { blockhash: NEVER_A_BLOCKHASH, lastValidBlockHeight: 0n },
        m
      ),
    (m) => appendTransactionMessageInstructions([memo], m)
  );
  return new Uint8Array(
    getTransactionEncoder().encode(compileTransaction(message))
  );
}

/**
 * The secret from `wallet`'s signed `secretTransaction` of `kind`:
 * `SHA-256("bench-trust-secret-v2" ‖ signature)` (v1: under
 * `"bench-trust-secret-v1"`). Refuses a transaction that isn't that one, or
 * that the wallet didn't sign.
 */
export async function secretFromSigned(
  mint: Address,
  wallet: Address,
  signed: ReadonlyUint8Array,
  kind: SecretKind
): Promise<Uint8Array> {
  const expected = getTransactionDecoder().decode(
    secretTransaction(mint, wallet, kind)
  );
  const transaction = getTransactionDecoder().decode(signed);
  const same =
    transaction.messageBytes.length === expected.messageBytes.length &&
    transaction.messageBytes.every(
      (byte, i) => byte === expected.messageBytes[i]
    );
  if (!same) throw new Error("Not the transaction a secret comes from");
  const signature = transaction.signatures[wallet];
  if (!signature) throw new Error("The wallet didn't sign");
  return sha256(concat([utf8(secretTerms(mint, kind).domain), signature]));
}

/** Lowercase hex, for the requests that carry a seal or a secret. */
export function toHex(bytes: ReadonlyUint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(
    ""
  );
}

/** Bytes from lowercase or uppercase hex of exactly `length` bytes. */
export function fromHex(text: string, length: number): Uint8Array {
  if (!new RegExp(`^[0-9a-fA-F]{${length * 2}}$`).test(text))
    throw new Error(`Expected ${length} bytes of hex`);
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++)
    out[i] = parseInt(text.slice(2 * i, 2 * i + 2), 16);
  return out;
}
