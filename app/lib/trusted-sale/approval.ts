/**
 * Bench's deposit approval as a member's browser reads it in a deposit Bench
 * prepared (docs/connections-and-approvals.md §5; step 15): the 153-byte
 * message Bench's approval key signs,
 *
 *   "bench-approval-v2" (17) ‖ program id (32) ‖ wallet (32) ‖ mint (32) ‖
 *   expires_at (i64 little-endian, 8) ‖ seal (32)
 *
 * carried by the Ed25519 precompile instruction directly before
 * `presale_deposit`. The program takes the order's seal from it and keeps it
 * in the ticket, so the browser holds the message to the seal it made itself
 * before the wallet signs (client.ts): Bench can't swap the member's level.
 *
 * The instruction is read the way the program reads it
 * (anchor/programs/bench/src/precompile.rs, `own_signature`): exactly one
 * signature, whose signature, public key and message all sit inside the
 * instruction (each offset's instruction index 0xFFFF) and within its data,
 * in any layout. So the message read here is the one the program checks.
 * The key and the signature are the program's and the precompile's to check:
 * an approval signed with another key fails on the chain, and moves nothing.
 *
 * No server-only code: the server writes the same message
 * (app/lib/server/approval-signer.ts).
 */
import {
  getAddressDecoder,
  type Address,
  type ReadonlyUint8Array,
} from "@solana/kit";

/** The first bytes of a deposit approval since step 15. */
export const APPROVAL_DOMAIN = "bench-approval-v2";
/** Its length: v1's 121 bytes and the seal. */
export const APPROVAL_MESSAGE_LENGTH = 153;

/** Offsets' instruction index meaning "this instruction". */
const THIS_INSTRUCTION = 0xffff;
const SIGNATURE_LENGTH = 64;
const PUBLIC_KEY_LENGTH = 32;

const DOMAIN = new TextEncoder().encode(APPROVAL_DOMAIN);
const PROGRAM_AT = DOMAIN.length;
const WALLET_AT = PROGRAM_AT + 32;
const MINT_AT = WALLET_AT + 32;
const EXPIRY_AT = MINT_AT + 32;
const SEAL_AT = EXPIRY_AT + 8;

/**
 * The message an Ed25519 precompile instruction's `data` has verified, read
 * as the program reads it (see above); null for data the program refuses.
 */
export function approvalMessageOf(data: ReadonlyUint8Array): Uint8Array | null {
  // The header and one offsets struct.
  if (data.length < 16 || data[0] !== 1) return null;
  const field = (at: number) => data[at] | (data[at + 1] << 8);
  const [signatureOffset, signatureIx] = [field(2), field(4)];
  const [keyOffset, keyIx] = [field(6), field(8)];
  const [messageOffset, messageLength, messageIx] = [
    field(10),
    field(12),
    field(14),
  ];
  if (
    signatureIx !== THIS_INSTRUCTION ||
    keyIx !== THIS_INSTRUCTION ||
    messageIx !== THIS_INSTRUCTION
  )
    return null;
  const fits = (offset: number, length: number) =>
    offset + length <= data.length;
  if (
    !fits(signatureOffset, SIGNATURE_LENGTH) ||
    !fits(keyOffset, PUBLIC_KEY_LENGTH) ||
    !fits(messageOffset, messageLength)
  )
    return null;
  return Uint8Array.from(
    data.slice(messageOffset, messageOffset + messageLength)
  );
}

/** What a deposit approval names. */
export type ApprovalTerms = {
  programId: Address;
  /** The depositor: the member's own wallet. */
  wallet: Address;
  mint: Address;
  /** Unix seconds; the program takes it only while current, and at most 15 minutes ahead. */
  expiresAt: bigint;
  /** The seal of the order's trust level (seal.ts). */
  seal: Uint8Array;
};

/** The terms `message` names; null if it isn't a deposit approval of today's kind (v1's 121 bytes included). */
export function readApprovalMessage(
  message: ReadonlyUint8Array
): ApprovalTerms | null {
  if (message.length !== APPROVAL_MESSAGE_LENGTH) return null;
  if (!DOMAIN.every((byte, i) => message[i] === byte)) return null;
  const bytes = Uint8Array.from(message);
  const decoder = getAddressDecoder();
  return {
    programId: decoder.decode(bytes.subarray(PROGRAM_AT, WALLET_AT)),
    wallet: decoder.decode(bytes.subarray(WALLET_AT, MINT_AT)),
    mint: decoder.decode(bytes.subarray(MINT_AT, EXPIRY_AT)),
    expiresAt: new DataView(bytes.buffer).getBigInt64(EXPIRY_AT, true),
    seal: bytes.slice(SEAL_AT),
  };
}
