/**
 * Reading a version 1 transaction as a cluster does, before anything looks
 * at what it does: one module for the relays (app/lib/server) and for the
 * browser's checks of what Bench prepared (app/lib/trusted-sale/client.ts),
 * since the second review's H-27 and H-38. No server-only code.
 *
 *   decodeWireTransaction(base64)  → the transaction, written back byte for byte
 *   decodeV1Message(transaction)   → its version 1 message, read and written
 *                                    back byte for byte, `malformedV1Message`
 *                                    asked first
 *
 * Kit reads, and writes back unchanged, what it leaves to the cluster. What
 * the cluster refuses, or might read otherwise, is refused here before any
 * check, signer or RPC sees it (`malformedV1Message`).
 *
 * **A lone priority-fee bit.** The priority fee is one u64 that takes the
 * config mask's bits 0 and 1 together. A mask with only one of them is half
 * a fee: kit 8.6.0 refuses it itself (its config decoder throws), but
 * nothing in the format says how a later reader would count its value
 * bytes, and every instruction after the config moves with that count. So
 * it is refused here explicitly, from the message's own bytes before kit
 * reads the config (`rawConfigMask`), and again in `malformedV1Message`:
 * whatever a later kit makes of it, no relay and no browser check reads
 * such a message further.
 *
 * Every refusal goes through `refuse` (a relay passes its own
 * `bad_transaction` error; by default `MalformedTransactionError`). No
 * message names an address, a key or a value of the transaction.
 */
import {
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getCompiledTransactionMessageEncoder,
  getTransactionDecoder,
  getTransactionEncoder,
  TRANSACTION_CONFIG_COMPUTE_UNIT_LIMIT_BIT_MASK,
  TRANSACTION_CONFIG_HEAP_SIZE_BIT_MASK,
  TRANSACTION_CONFIG_LOADED_ACCOUNTS_DATA_SIZE_LIMIT_BIT_MASK,
  TRANSACTION_CONFIG_PRIORITY_FEE_LAMPORTS_BIT_MASK,
  V1_TRANSACTION_SIZE_LIMIT,
  type CompiledTransactionMessageWithLifetime,
  type ReadonlyUint8Array,
  type Transaction,
  type V1CompiledTransactionMessage,
} from "@solana/kit";

/** The size limit of a version 1 transaction, in bytes. */
export const MAX_TRANSACTION_SIZE = V1_TRANSACTION_SIZE_LIMIT;

/**
 * The config mask bits a version 1 message may set: the priority fee (bits
 * 0 and 1, together), the compute unit limit (2), the loaded accounts data
 * size limit (3) and the heap size (4).
 */
export const KNOWN_CONFIG_BITS =
  TRANSACTION_CONFIG_PRIORITY_FEE_LAMPORTS_BIT_MASK |
  TRANSACTION_CONFIG_COMPUTE_UNIT_LIMIT_BIT_MASK |
  TRANSACTION_CONFIG_LOADED_ACCOUNTS_DATA_SIZE_LIMIT_BIT_MASK |
  TRANSACTION_CONFIG_HEAP_SIZE_BIT_MASK;

/** A version 1 message's first byte: the version, with the high bit. */
const VERSION_1_PREFIX = 0x81;
/** Where a version 1 message keeps its config mask: after the version byte and the 3-byte header. */
const CONFIG_MASK_OFFSET = 4;

/** What these readers refuse with where the caller gives nothing else. */
export class MalformedTransactionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MalformedTransactionError";
  }
}

/**
 * What kind of refusal it is: bytes that can't be read as a transaction
 * or a message (`unreadable`), a message of another version than 1
 * (`not_version_1`), or a version 1 message a cluster may read otherwise
 * (`malformed`). A relay refuses all three alike; the browser tells a
 * transaction of another version apart (trusted-sale/client.ts).
 */
export type RefusalKind = "unreadable" | "not_version_1" | "malformed";

/** How a caller has a refusal thrown: its own error, with this message. */
export type Refuse = (message: string, kind: RefusalKind) => Error;

const malformed: Refuse = (message) => new MalformedTransactionError(message);

const sameBytes = (a: ReadonlyUint8Array, b: ReadonlyUint8Array) =>
  a.length === b.length && a.every((byte, i) => byte === b[i]);

/** Whether `mask` sets one of the priority fee's two bits without the other. */
export function hasLoneFeeBit(mask: number): boolean {
  const fee = mask & TRANSACTION_CONFIG_PRIORITY_FEE_LAMPORTS_BIT_MASK;
  return fee !== 0 && fee !== TRANSACTION_CONFIG_PRIORITY_FEE_LAMPORTS_BIT_MASK;
}

/**
 * The config mask of a version 1 message as its bytes have it, before any
 * reader counts the values it calls for; null for bytes that aren't a
 * version 1 message that long.
 */
export function rawConfigMask(messageBytes: ReadonlyUint8Array): number | null {
  if (
    messageBytes.length < CONFIG_MASK_OFFSET + 4 ||
    messageBytes[0] !== VERSION_1_PREFIX
  )
    return null;
  const at = CONFIG_MASK_OFFSET;
  return (
    (messageBytes[at] |
      (messageBytes[at + 1] << 8) |
      (messageBytes[at + 2] << 16) |
      (messageBytes[at + 3] << 24)) >>>
    0
  );
}

/**
 * Reads a base64 wire transaction, refusing anything that isn't one.
 *
 * Kit reads a version 1 transaction message first: the message is all but
 * the last 64 bytes per required signature (the second byte), so bytes added
 * anywhere end up inside the message, where `decodeV1Message` (or a relay's
 * rebuild of the message) finds them. Written back here, the transaction
 * must be the bytes that were sent: that refuses a version 1 message behind
 * a signatures-first count, which kit reads the legacy way and writes back
 * message first. A message kit can read but not write back (no required
 * signature, or an address among the signers twice) is refused here too.
 */
export function decodeWireTransaction(
  base64: string,
  refuse: Refuse = malformed
): Transaction {
  let bytes: ReadonlyUint8Array;
  try {
    bytes = getBase64Encoder().encode(base64);
  } catch {
    throw refuse("The transaction isn't base64", "unreadable");
  }
  if (bytes.length > MAX_TRANSACTION_SIZE)
    throw refuse("The transaction is too large", "unreadable");
  let transaction: Transaction;
  let written: ReadonlyUint8Array;
  try {
    transaction = getTransactionDecoder().decode(bytes);
    written = getTransactionEncoder().encode(transaction);
  } catch {
    throw refuse("The transaction can't be read", "unreadable");
  }
  if (!sameBytes(written, bytes))
    throw refuse("The transaction has unexpected bytes", "unreadable");
  return transaction;
}

/**
 * Why a version 1 message is none a relay or a browser check should read
 * further, or null. Kit reads, and writes back unchanged, what it leaves to
 * the cluster: mask bits it gives no meaning to, header counts beyond the
 * accounts, a read-only fee payer, an account named twice, and instruction
 * indices past the accounts (which decompile to nothing). A lone priority-fee
 * bit is refused too (see the top of this file), whatever a reader makes of
 * it. Asked before the message's instructions are read, so none of these
 * reaches a check, a signer or the RPC.
 */
export function malformedV1Message(
  compiled: V1CompiledTransactionMessage
): string | null {
  const { header, staticAccounts } = compiled;
  if (compiled.configMask & ~KNOWN_CONFIG_BITS)
    return "The transaction's config sets bits no setting has";
  if (hasLoneFeeBit(compiled.configMask))
    return "The transaction's config sets half a priority fee";
  if (
    header.numSignerAccounts < 1 ||
    header.numReadonlySignerAccounts >= header.numSignerAccounts ||
    header.numSignerAccounts + header.numReadonlyNonSignerAccounts >
      staticAccounts.length
  )
    return "The transaction's header doesn't fit its accounts";
  if (new Set(staticAccounts).size !== staticAccounts.length)
    return "The transaction names an account twice";
  const named = (index: number) => index < staticAccounts.length;
  if (
    compiled.instructionHeaders.some(
      (instruction) => !named(instruction.programAccountIndex)
    ) ||
    compiled.instructionPayloads.some(
      (payload) => !payload.instructionAccountIndices.every(named)
    )
  )
    return "An instruction names an account the transaction doesn't have";
  return null;
}

/**
 * `transaction`'s message as a version 1 message, refused unless it is one a
 * cluster reads as kit does: no lone priority-fee bit in its own bytes, read
 * by kit and written back byte for byte, version 1, and nothing
 * `malformedV1Message` refuses.
 */
export function decodeV1Message(
  transaction: Pick<Transaction, "messageBytes">,
  refuse: Refuse = malformed
): V1CompiledTransactionMessage & CompiledTransactionMessageWithLifetime {
  const { messageBytes } = transaction;
  // Before kit counts the config's values: what any reader makes of half a
  // fee doesn't matter, it isn't read.
  const mask = rawConfigMask(messageBytes);
  if (mask !== null && hasLoneFeeBit(mask))
    throw refuse(
      "The transaction's config sets half a priority fee",
      "malformed"
    );
  let compiled;
  try {
    compiled = getCompiledTransactionMessageDecoder().decode(messageBytes);
  } catch {
    throw refuse("The transaction message can't be read", "unreadable");
  }
  if (
    !sameBytes(
      getCompiledTransactionMessageEncoder().encode(compiled),
      messageBytes
    )
  )
    throw refuse("The transaction message has unexpected bytes", "unreadable");
  if (compiled.version !== 1)
    throw refuse("Only version 1 transactions are relayed", "not_version_1");
  const problem = malformedV1Message(compiled);
  if (problem) throw refuse(problem, "malformed");
  return compiled;
}
