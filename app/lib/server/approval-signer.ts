import "server-only";
import {
  address,
  getAddressDecoder,
  getAddressEncoder,
  getPublicKeyFromAddress,
  verifySignature,
  type Address,
  type Instruction,
  type ReadonlyUint8Array,
  type SignatureBytes,
} from "@solana/kit";
import { BENCH_PROGRAM_ADDRESS } from "../../generated/bench";
import { isDepositSeal } from "../chain/ticket-seal";
import {
  KEY_APPROVAL_MESSAGE_LENGTH,
  keyApprovalMessage,
  type KeyApprovalTerms,
} from "../pull-keys/encoding";
import { loadKeypairFile, type MessageSigner } from "./bench-payer";
import { serverEnv } from "./env";
import { guardedSigner, refuseTestKey } from "./server-keys";

/**
 * Trusted-sale approvals (docs/creator-withdrawal-model.md, Connections;
 * docs/connections-and-approvals.md §5): with its approval key, Bench's
 * backend signs that one wallet may deposit into one token's trusted sale
 * until `expiresAt`, with the order sealed as `seal`. The 153-byte message
 * (version 2, step 15) is
 *
 *   "bench-approval-v2" (17) ‖ program id (32) ‖ buyer wallet (32) ‖ mint (32) ‖ expires_at (i64 little-endian, 8) ‖ seal (32)
 *
 * and goes into the deposit transaction as an Ed25519 precompile check
 * directly before `presale_deposit`. The program reads the same bytes and
 * compares them, so an approval works for one program, one wallet, one token,
 * once (each ticket's approval expiry only moves forward), and it stores the
 * seal in the ticket. The seal is the order's trust level, hidden
 * (app/lib/trusted-sale/seal.ts): Bench signs one only once it holds the
 * level and the secret it was made from (trust-levels.ts), so it can always
 * reveal the order at the close.
 *
 * Key approvals (docs/connections-and-approvals.md, Wallet authority 2 and 4;
 * the audit's findings H003 and H002, 2026-11-26): the same key approves an
 * owner's first pull key and a replacement of their keys, in the 126-byte
 * message of app/lib/pull-keys/encoding.ts (keyApprovalMessage), carried by
 * an Ed25519 instruction in the same layout directly before the new key's
 * proof. Bench's backend signs one only for one of the member's sign-in
 * passkeys (pull-key-approval.ts).
 *
 * The approval key decides only who may deposit and which passkey may
 * become a pull key; it can't move anyone's SOL or tokens. It is a keypair
 * file outside git (APPROVAL_SIGNER_KEYPAIR_PATH): on local and devnet the
 * developer's, in production a secret the host holds as a file (decided
 * 2026-11-27: the user generates the key and shares only its public key;
 * server-keys.ts). In production the server loads it at start, with
 * bench_payer (instrumentation.ts); elsewhere deposits and Bench's approval
 * of a key load it. A take-back, a withdrawal or a pull never waits on it:
 * bench_payer signs whatever the program's settings say of the approval
 * key, so a rotation of it stops approvals alone (the second review's
 * H-26; the verification round's N-10; server-keys.ts).
 */

export const APPROVAL_DOMAIN = "bench-approval-v2";
export const APPROVAL_MESSAGE_LENGTH = 153;
/** Where the seal sits in the message: its last 32 bytes. */
const SEAL_OFFSET = 121;
/** How far ahead the backend issues an approval: about 10 minutes (docs §5). */
export const APPROVAL_LIFETIME_SECONDS = 600n;
/** The longest lifetime `presale_deposit` accepts. */
export const MAX_APPROVAL_LIFETIME_SECONDS = 900n;
/** Solana's Ed25519 signature-check precompile. */
export const ED25519_PROGRAM_ADDRESS = address(
  "Ed25519SigVerify111111111111111111111111111"
);

const DOMAIN_BYTES = new TextEncoder().encode(APPROVAL_DOMAIN);
const I64_MIN = -(2n ** 63n);
const I64_MAX = 2n ** 63n - 1n;

export type ApprovalTerms = {
  /** Default: Bench's program. The message names it, so an approval works for that program only. */
  programId?: Address;
  /** The buyer: the member's own Bench wallet, which must sign the deposit. */
  wallet: Address;
  mint: Address;
  /** Unix seconds; the approval is valid until then. */
  expiresAt: bigint;
  /** The order's seal (32 bytes): the program stores it in the ticket. */
  seal: ReadonlyUint8Array;
};

/**
 * Whether the program takes `seal` as an order's seal: 32 bytes, neither all
 * zero (no order) nor one of the states a payout leaves in a ticket: all
 * 0xFF (a refund waits, `REFUND_WAITING`) or 24 bytes of 0xFE first (tokens
 * wait, since the second review's H-04). The shared module says which
 * (app/lib/chain/ticket-seal.ts: isDepositSeal). The program refuses any
 * other with `BadSeal`, so Bench signs none.
 */
export function isApprovableSeal(seal: ReadonlyUint8Array): boolean {
  return isDepositSeal(seal);
}

/** The 153 bytes an approval signs (see above). */
export function approvalMessage(terms: ApprovalTerms): Uint8Array {
  const { expiresAt, seal } = terms;
  if (
    typeof expiresAt !== "bigint" ||
    expiresAt < I64_MIN ||
    expiresAt > I64_MAX
  )
    throw new Error("expiresAt must be an i64 (bigint)");
  if (!(seal instanceof Uint8Array) || seal.length !== 32)
    throw new Error("A seal is 32 bytes");
  const encoder = getAddressEncoder();
  const message = new Uint8Array(APPROVAL_MESSAGE_LENGTH);
  message.set(DOMAIN_BYTES, 0);
  message.set(encoder.encode(terms.programId ?? BENCH_PROGRAM_ADDRESS), 17);
  message.set(encoder.encode(terms.wallet), 49);
  message.set(encoder.encode(terms.mint), 81);
  new DataView(message.buffer).setBigInt64(113, expiresAt, true);
  message.set(seal, SEAL_OFFSET);
  return message;
}

/** The terms an approval message names, or null if it isn't one (a version 1 message included). */
export function readApprovalMessage(
  message: ReadonlyUint8Array
): Required<ApprovalTerms> | null {
  if (message.length !== APPROVAL_MESSAGE_LENGTH) return null;
  for (let i = 0; i < DOMAIN_BYTES.length; i++)
    if (message[i] !== DOMAIN_BYTES[i]) return null;
  const decoder = getAddressDecoder();
  const bytes = Uint8Array.from(message);
  return {
    programId: decoder.decode(bytes.subarray(17, 49)),
    wallet: decoder.decode(bytes.subarray(49, 81)),
    mint: decoder.decode(bytes.subarray(81, 113)),
    expiresAt: new DataView(bytes.buffer).getBigInt64(113, true),
    seal: bytes.slice(SEAL_OFFSET, SEAL_OFFSET + 32),
  };
}

/**
 * The expiry of a fresh approval for a deposit: about 10 minutes ahead, and
 * always later than the ticket's last approval, which the program requires
 * (an approval works once). So a deposit right after a withdrawal never
 * waits. `lastUsed` is the ticket's `last_approval_expires_at` (0 without a
 * ticket). Throws if that would exceed the program's lifetime cap, which
 * approvals issued here never reach.
 */
export function approvalExpiry(nowSeconds: bigint, lastUsed: bigint): bigint {
  const ahead = nowSeconds + APPROVAL_LIFETIME_SECONDS;
  const expiry = lastUsed >= ahead ? lastUsed + 1n : ahead;
  if (expiry > nowSeconds + MAX_APPROVAL_LIFETIME_SECONDS)
    throw new Error(
      "The ticket's last approval expires too far ahead for a new one"
    );
  return expiry;
}

// ---------------------------------------------------------------- the approval key

/** The settings the approval key comes from (serverEnv by default). */
export type ApprovalKeySettings = {
  NODE_ENV: string;
  APPROVAL_SIGNER_KEYPAIR_PATH: string;
};

/**
 * Loads the approval key from its settings: a keypair file, in every
 * environment (non-extractable, like bench_payer's; its bytes never show:
 * bench-payer.ts: loadKeypairFile). A key whose secret is public is
 * refused (server-keys.ts: PUBLIC_TEST_KEYS).
 */
export async function loadApprovalSigner(
  settings: ApprovalKeySettings
): Promise<MessageSigner> {
  if (!settings.APPROVAL_SIGNER_KEYPAIR_PATH)
    throw new Error("APPROVAL_SIGNER_KEYPAIR_PATH is not set");
  return refuseTestKey(
    await loadKeypairFile(settings.APPROVAL_SIGNER_KEYPAIR_PATH),
    "The approval key"
  );
}

/**
 * The loaded key, on `globalThis`: one per process however Next splits the
 * instrumentation's modules from the routes', so the key the start check
 * loaded is the one every route signs with (the verification round's N-25).
 */
const SIGNER_KEY = Symbol.for("bench.approvalSigner");
type SignerScope = { [SIGNER_KEY]?: Promise<MessageSigner> };

/**
 * Bench's approval key for this environment, loaded once. It signs only
 * while the program's global settings name it as the approval signer
 * (server-keys.ts: guardedSigner).
 */
export function approvalSigner(): Promise<MessageSigner> {
  const scope = globalThis as SignerScope;
  const loading = (scope[SIGNER_KEY] ??= loadApprovalSigner(serverEnv)
    .then((loaded) => guardedSigner(loaded, "approval"))
    .catch((error: unknown) => {
      delete scope[SIGNER_KEY]; // a fixed setting works on the next request
      throw error;
    }));
  return loading;
}

/**
 * The approval key's address where this process has one configured, else
 * none: for the checks that keep another key from being it (the uploader's,
 * token-opening-runtime.ts).
 */
export async function approvalKeyAddresses(): Promise<Address[]> {
  if (!serverEnv.APPROVAL_SIGNER_KEYPAIR_PATH) return [];
  return [(await approvalSigner()).address];
}

export type SignedApproval = Required<ApprovalTerms> & {
  message: Uint8Array;
  signature: SignatureBytes;
  /** The approval key's address: the program checks it is `global.approval_signer`. */
  signer: Address;
};

/**
 * Signs an approval with `key` (default: this environment's approval key).
 * Refuses a seal the program would refuse (`isApprovableSeal`) before
 * anything is signed.
 */
export async function signApproval(
  terms: ApprovalTerms,
  key?: MessageSigner
): Promise<SignedApproval> {
  const message = approvalMessage(terms);
  if (!isApprovableSeal(terms.seal))
    throw new Error("Not a seal the program takes");
  const approvalKey = key ?? (await approvalSigner());
  return {
    programId: terms.programId ?? BENCH_PROGRAM_ADDRESS,
    wallet: terms.wallet,
    mint: terms.mint,
    expiresAt: terms.expiresAt,
    seal: Uint8Array.from(terms.seal),
    message,
    signature: await approvalKey.sign(message),
    signer: approvalKey.address,
  };
}

export type SignedKeyApproval = KeyApprovalTerms & {
  message: Uint8Array;
  signature: SignatureBytes;
  /** The approval key's address: the program checks it is `global.approval_signer`. */
  signer: Address;
};

/**
 * Signs Bench's approval of `terms.key` as `terms.owner`'s pull key for one
 * step, the first key or a replacement (docs/connections-and-approvals.md,
 * Wallet authority 2 and 4; the audit's findings H003 and H002, 2026-11-26),
 * with `key` (default: this environment's approval key, the one deposits
 * use). Nothing here decides whether Bench gives one: POST
 * /api/pull-keys/approval does, for one of the member's sign-in passkeys
 * only (pull-key-approval.ts). A key or a step the program would refuse is
 * refused before anything is signed (keyApprovalMessage).
 */
export async function signKeyApproval(
  terms: KeyApprovalTerms,
  key?: MessageSigner
): Promise<SignedKeyApproval> {
  const message = keyApprovalMessage(terms);
  const approvalKey = key ?? (await approvalSigner());
  return {
    programId: terms.programId,
    owner: terms.owner,
    key: Uint8Array.from(terms.key),
    step: terms.step,
    expiresAt: terms.expiresAt,
    message,
    signature: await approvalKey.sign(message),
    signer: approvalKey.address,
  };
}

/** Whether `signature` is `signer`'s Ed25519 signature over `message`. */
export async function isApprovalSignatureValid(approval: {
  message: ReadonlyUint8Array;
  signature: ReadonlyUint8Array;
  signer: Address;
}): Promise<boolean> {
  if (approval.signature.length !== 64) return false;
  try {
    return await verifySignature(
      await getPublicKeyFromAddress(approval.signer),
      Uint8Array.from(approval.signature) as SignatureBytes,
      approval.message
    );
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- the Ed25519 instruction

/** num_signatures (1), padding (1), one 14-byte offsets struct. */
const OFFSETS_END = 16;
const PUBLIC_KEY_OFFSET = OFFSETS_END;
const SIGNATURE_OFFSET = PUBLIC_KEY_OFFSET + 32;
const MESSAGE_OFFSET = SIGNATURE_OFFSET + 64;
/** An offset's instruction index meaning "this instruction". */
const THIS_INSTRUCTION = 0xffff;

/**
 * The Ed25519 precompile instruction that carries one of Bench's approvals:
 * exactly one signature, with its public key, signature and message all
 * inside the instruction itself (every offset's instruction index 0xFFFF),
 * in the layout of Solana's own helper
 * (`new_ed25519_instruction_with_signature`). The message is a deposit's
 * (153 bytes), which goes directly before `presale_deposit`, or a pull
 * key's (126 bytes), which goes directly before the new key's proof; the
 * layout is the same, the message's length aside.
 */
export function approvalInstruction(approval: {
  message: ReadonlyUint8Array;
  signature: ReadonlyUint8Array;
  signer: Address;
}): Instruction {
  const length = approval.message.length;
  if (
    length !== APPROVAL_MESSAGE_LENGTH &&
    length !== KEY_APPROVAL_MESSAGE_LENGTH
  )
    throw new Error(
      "A Bench approval message is 153 bytes (a deposit's) or 126 bytes (a pull key's)"
    );
  if (approval.signature.length !== 64)
    throw new Error("An Ed25519 signature is 64 bytes");
  const data = new Uint8Array(MESSAGE_OFFSET + length);
  const view = new DataView(data.buffer);
  data[0] = 1; // one signature
  data[1] = 0; // padding
  view.setUint16(2, SIGNATURE_OFFSET, true);
  view.setUint16(4, THIS_INSTRUCTION, true);
  view.setUint16(6, PUBLIC_KEY_OFFSET, true);
  view.setUint16(8, THIS_INSTRUCTION, true);
  view.setUint16(10, MESSAGE_OFFSET, true);
  view.setUint16(12, length, true);
  view.setUint16(14, THIS_INSTRUCTION, true);
  data.set(getAddressEncoder().encode(approval.signer), PUBLIC_KEY_OFFSET);
  data.set(approval.signature, SIGNATURE_OFFSET);
  data.set(approval.message, MESSAGE_OFFSET);
  return { programAddress: ED25519_PROGRAM_ADDRESS, data };
}

/**
 * Reads an Ed25519 precompile instruction's data as the program does: exactly
 * one signature, whose signature, public key and message all sit inside this
 * instruction (instruction index 0xFFFF) and within its data. Returns the
 * signing key, the signature and the message the precompile verifies, or null
 * for anything else (any offsets layout is accepted, as on-chain). The
 * message may be of any length: what it is, a deposit's approval
 * (readApprovalMessage) or a pull key's (pull-keys/encoding.ts:
 * readKeyApprovalMessage), is the caller's to read.
 */
export function readApprovalInstruction(data: ReadonlyUint8Array): {
  signer: Address;
  signature: SignatureBytes;
  message: Uint8Array;
} | null {
  if (data.length < OFFSETS_END || data[0] !== 1) return null;
  const field = (at: number) => data[at] | (data[at + 1] << 8);
  const [sigOffset, sigIx] = [field(2), field(4)];
  const [keyOffset, keyIx] = [field(6), field(8)];
  const [msgOffset, msgLength, msgIx] = [field(10), field(12), field(14)];
  if (
    sigIx !== THIS_INSTRUCTION ||
    keyIx !== THIS_INSTRUCTION ||
    msgIx !== THIS_INSTRUCTION
  )
    return null;
  const fits = (offset: number, length: number) =>
    offset + length <= data.length;
  if (
    !fits(sigOffset, 64) ||
    !fits(keyOffset, 32) ||
    !fits(msgOffset, msgLength)
  )
    return null;
  const bytes = Uint8Array.from(data);
  return {
    signer: getAddressDecoder().decode(
      bytes.subarray(keyOffset, keyOffset + 32)
    ),
    signature: bytes.slice(sigOffset, sigOffset + 64) as SignatureBytes,
    message: bytes.slice(msgOffset, msgOffset + msgLength),
  };
}
