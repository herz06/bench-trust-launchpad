import "server-only";
import {
  address,
  decompileTransactionMessage,
  getBase64EncodedWireTransaction,
  getPublicKeyFromAddress,
  getSignatureFromTransaction,
  verifySignature,
  type Address,
  type Base64EncodedWireTransaction,
  type Blockhash,
  type Decoder,
  type Instruction,
  type ReadonlyUint8Array,
  type Signature,
  type SignatureBytes,
  type Transaction,
  type V1TransactionConfig,
} from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  CANCEL_PULL_KEY_RECOVERY_DISCRIMINATOR,
  REGISTER_PULL_KEY_DISCRIMINATOR,
  START_PULL_KEY_RECOVERY_DISCRIMINATOR,
  findGlobalPda,
  findPullKeysPda,
  getCancelPullKeyRecoveryInstructionDataDecoder,
  getRegisterPullKeyInstructionDataDecoder,
  getStartPullKeyRecoveryInstructionDataDecoder,
} from "@/app/generated/bench";
import {
  KeyApprovalStep,
  MAX_KEY_APPROVAL_LIFETIME,
  readKeyApprovalMessage,
  sameKey,
} from "../pull-keys/encoding";
import {
  decodeV1Message,
  decodeWireTransaction as decodeWire,
  MAX_TRANSACTION_SIZE,
} from "../chain/v1-message";
import {
  ED25519_PROGRAM_ADDRESS,
  isApprovalSignatureValid,
  readApprovalInstruction,
} from "./approval-signer";
import type { MessageSigner } from "./bench-payer";
import type { PayerBudget } from "./payer-budget";
import { PAYER_COSTS } from "./payer-kinds";

/**
 * Relays a member's pull-key transaction (docs/connections-and-approvals.md,
 * Wallet authority): the browser builds it, Bench checks that it's exactly one
 * pull-key change for the member's own wallet, simulates it as the member
 * signed it, and only then adds bench_payer's signature, sends and confirms
 * it. Bench pays the fee and rent, so the check is strict: nothing else can
 * ride along on Bench's payer. The changes are three: an owner's first key,
 * a replacement of it, and a replacement's cancel (one pull key per owner
 * since 2026-11-28; adding and removing keys were removed from the program).
 * One change per member goes through at a time.
 * A change it handed on without seeing it land can be followed afterwards
 * (`followSentChange`).
 *
 * The first key and a replacement carry Bench's approval of the new key
 * (since 2026-11-26, the audit's findings H003 and H002): an Ed25519
 * instruction by Bench's approval key directly before the key's proof,
 * which POST /api/pull-keys/approval gives only for the member's sign-in
 * passkey (pull-key-approval.ts). The relay holds it to what the
 * program checks, as the trusted-sale relay holds a deposit's
 * (trusted-sale-relay.ts): Bench's key, this program, the member's wallet,
 * this key and this step, current by the chain's clock, and signed.
 */

export const SECP256R1_PROGRAM_ADDRESS = address(
  "Secp256r1SigVerify1111111111111111111111111"
);
export const COMPUTE_BUDGET_PROGRAM_ADDRESS = address(
  "ComputeBudget111111111111111111111111111111"
);
export const INSTRUCTIONS_SYSVAR_ADDRESS = address(
  "Sysvar1nstructions1111111111111111111111111"
);
export const SYSTEM_PROGRAM_ADDRESS = address(
  "11111111111111111111111111111111"
);

/** The size limit of a version 1 transaction, in bytes (../chain/v1-message.ts). */
export { MAX_TRANSACTION_SIZE };
/**
 * Caps on a relayed transaction's budget, which a version 1 transaction states in
 * its message config (never in ComputeBudget instructions, which are no-ops on
 * v1). Both limits are required: on v1 an unset limit means zero, not a default.
 */
export const MAX_COMPUTE_UNIT_LIMIT = 200_000;
/**
 * Loaded account data: Bench's program and a few small accounts. 2 MiB since
 * the program passed 1 MiB (1,145,576 bytes with the DLMM Pro launch, part 2
 * of that build: a 1 MiB limit then fails every one of these transactions
 * when the node loads the program). The 2 MiB limits of deposits and ticket
 * closes are the same cap: the three rise together if the program ever
 * nears it.
 */
export const MAX_LOADED_ACCOUNTS_DATA_SIZE = 2 * 1024 * 1024;

/**
 * How long a change's passkey approvals, and Bench's approval of a key,
 * must still be current past the chain's clock for the relay to send the
 * change (the second review's H-15): the program checks them against the
 * clock of the block that takes the transaction, a few seconds after the
 * simulation's, so one about to run out passes the simulation and then
 * fails on-chain at Bench's fee. The browser makes each approval to last
 * four minutes (pull-keys/encoding.ts: approvalExpiry), well past it.
 */
export const PASSKEY_EXPIRY_MARGIN = 30n;

export type PullKeyAction =
  "registerPullKey" | "startPullKeyRecovery" | "cancelPullKeyRecovery";

/**
 * Why a pull-key change didn't go through. Once a transaction is signed and
 * checked, where it failed says whether it can still land, so a page can
 * tell a change that may yet arrive from one that certainly won't:
 * - `simulation_unavailable`: the RPC didn't answer the simulation. Nothing
 *   was signed by Bench or sent;
 * - `simulation_failed`: the simulation refused it. Nothing was signed by
 *   Bench or sent;
 * - `send_failed`: sending it failed. It may have reached the node, and may
 *   still land;
 * - `not_confirmed`: it was sent, and its confirmation didn't come in
 *   time. It may still land;
 * - `failed_on_chain`: it landed, and the program refused it. Nothing
 *   changed; Bench's payer paid the fee.
 * `send_failed` is also what the route answers for a failure it didn't
 * expect (relay-handler.ts). `not_set_up` refuses a first passkey to a
 * member who hasn't finished signing up or hasn't accepted the terms as they
 * stand now, before anything is signed or sent. `change_pending` refuses a
 * change while an earlier one of the member's is still on its way through
 * the relay, before anything is read. Four refuse a first key or a
 * replacement for Bench's approval of the key, before anything is signed or
 * sent: `missing_approval`, none directly before the key's proof;
 * `bad_approval`, one that isn't Bench's for this program, the member's
 * wallet, this key and this step, or that is valid for too long (by the
 * chain's clock or by this server's) or whose signature doesn't verify;
 * `approval_expired`, one whose time ran out or runs out within
 * PASSKEY_EXPIRY_MARGIN (a new one can be asked for); and
 * `approval_unavailable`, the approval key or the chain's clock couldn't be
 * read to check it. `passkey_approval_expired` refuses any change whose
 * passkey approval or new key's proof runs out within PASSKEY_EXPIRY_MARGIN
 * of the chain's clock, before anything is signed or sent (the second
 * review's H-15): approved again, it goes through.
 */
export type RelayErrorCode =
  | "bad_request"
  | "forbidden"
  | "signed_out"
  | "not_in_network"
  | "not_set_up"
  | "unknown_member"
  | "bad_transaction"
  | "wrong_wallet"
  | "rate_limited"
  | "change_pending"
  | "missing_approval"
  | "bad_approval"
  | "approval_expired"
  | "approval_unavailable"
  | "passkey_approval_expired"
  | "simulation_failed"
  | "simulation_unavailable"
  | "over_budget"
  | "send_failed"
  | "not_confirmed"
  | "failed_on_chain";

export const STATUS: Record<RelayErrorCode, number> = {
  bad_request: 400,
  forbidden: 403,
  signed_out: 401,
  not_in_network: 403,
  not_set_up: 403,
  unknown_member: 404,
  bad_transaction: 400,
  wrong_wallet: 403,
  rate_limited: 429,
  change_pending: 409,
  missing_approval: 400,
  bad_approval: 400,
  approval_expired: 400,
  approval_unavailable: 503,
  passkey_approval_expired: 400,
  simulation_failed: 422,
  simulation_unavailable: 503,
  over_budget: 503,
  send_failed: 502,
  not_confirmed: 504,
  failed_on_chain: 422,
};

/**
 * A pull-key change the relay handed to the RPC: what it was, and what it
 * takes to follow it on the chain. Nothing of the member or their wallet.
 */
export type SentPullKeyChange = {
  action: PullKeyAction;
  signature: Signature;
  /**
   * Its recent blockhash: it can land while this is valid. A pull-key change
   * never runs on a durable nonce, since nothing but Bench's approval and
   * its passkey checks may come before its Bench instruction
   * (checkPullKeyTransaction), never the nonce advance a durable nonce needs
   * first (and the program refuses one for the first key and a
   * replacement).
   */
  blockhash: Blockhash;
};

export class RelayError extends Error {
  readonly status: number;
  constructor(
    readonly code: RelayErrorCode,
    message: string,
    readonly logs?: readonly string[],
    /**
     * Set where the change was handed to the RPC and may still land
     * (`send_failed` after the send, `not_confirmed`), so that it can be
     * followed after the answer.
     */
    readonly sent?: SentPullKeyChange
  ) {
    super(message);
    this.name = "RelayError";
    this.status = STATUS[code];
  }
}

const badTransaction = (message: string) =>
  new RelayError("bad_transaction", message);
const badApproval = (message: string) =>
  new RelayError("bad_approval", message);

/** The accounts a member's pull-key instruction must use, derived on the server. */
export type ExpectedAccounts = {
  benchPayer: Address;
  /** The member's wallet, from the database. */
  wallet: Address;
  global: Address;
  /** The member's pull-keys PDA, from their wallet. */
  pullKeys: Address;
};

type Shape = {
  action: PullKeyAction;
  discriminator: ReadonlyUint8Array;
  /** secp256r1 instructions directly before the Bench instruction. */
  passkeySignatures: number;
  /** Whether the member's wallet signs (cancelling needs only a passkey). */
  ownerSigns: boolean;
  /**
   * The first key and a replacement: Bench's approval, first in the
   * transaction, must name this step and the key the instruction's data
   * registers. Null for the cancel, which a registered key approves.
   */
  benchApproval: {
    step: KeyApprovalStep;
    key: (data: ReadonlyUint8Array) => ReadonlyUint8Array;
  } | null;
  data: () => Decoder<unknown>;
  /**
   * The expiries of the passkey approvals the instruction's data carries:
   * a new key's proof, or a registered key's approval. Each must stay
   * current at least PASSKEY_EXPIRY_MARGIN seconds past the chain's clock
   * (the second review's H-15).
   */
  passkeyExpiries: (data: ReadonlyUint8Array) => readonly bigint[];
  /** The instruction's accounts, in order. */
  accounts: (expected: ExpectedAccounts) => readonly Address[];
};

const SHAPES: readonly Shape[] = [
  {
    action: "registerPullKey",
    discriminator: REGISTER_PULL_KEY_DISCRIMINATOR,
    passkeySignatures: 1,
    ownerSigns: true,
    benchApproval: {
      step: KeyApprovalStep.FirstKey,
      key: (data) =>
        getRegisterPullKeyInstructionDataDecoder().decode(data).key,
    },
    data: getRegisterPullKeyInstructionDataDecoder,
    passkeyExpiries: (data) => [
      getRegisterPullKeyInstructionDataDecoder().decode(data).proof.expiresAt,
    ],
    accounts: (e) => [
      e.benchPayer,
      e.wallet,
      e.global,
      e.pullKeys,
      INSTRUCTIONS_SYSVAR_ADDRESS,
      SYSTEM_PROGRAM_ADDRESS,
    ],
  },
  {
    action: "startPullKeyRecovery",
    discriminator: START_PULL_KEY_RECOVERY_DISCRIMINATOR,
    passkeySignatures: 1,
    ownerSigns: true,
    benchApproval: {
      step: KeyApprovalStep.Replacement,
      key: (data) =>
        getStartPullKeyRecoveryInstructionDataDecoder().decode(data).newKey,
    },
    data: getStartPullKeyRecoveryInstructionDataDecoder,
    passkeyExpiries: (data) => [
      getStartPullKeyRecoveryInstructionDataDecoder().decode(data).proof
        .expiresAt,
    ],
    accounts: (e) => [
      e.wallet,
      e.global,
      e.pullKeys,
      INSTRUCTIONS_SYSVAR_ADDRESS,
    ],
  },
  {
    action: "cancelPullKeyRecovery",
    discriminator: CANCEL_PULL_KEY_RECOVERY_DISCRIMINATOR,
    passkeySignatures: 1,
    ownerSigns: false,
    benchApproval: null,
    data: getCancelPullKeyRecoveryInstructionDataDecoder,
    passkeyExpiries: (data) => [
      getCancelPullKeyRecoveryInstructionDataDecoder().decode(data).approval
        .expiresAt,
    ],
    accounts: (e) => [e.global, e.pullKeys, INSTRUCTIONS_SYSVAR_ADDRESS],
  },
];

const startsWith = (data: ReadonlyUint8Array, prefix: ReadonlyUint8Array) =>
  data.length >= prefix.length && prefix.every((byte, i) => data[i] === byte);

/**
 * Reads a base64 wire transaction, refusing anything that isn't one, as
 * every relay does (../chain/v1-message.ts: decodeWireTransaction): a
 * refusal here is `bad_transaction`.
 */
export function decodeWireTransaction(base64: string): Transaction {
  return decodeWire(base64, badTransaction);
}

/** Refuses a budget that's missing, over the caps or asks for more heap. */
function checkBudget(config: V1TransactionConfig | undefined) {
  const {
    computeUnitLimit,
    loadedAccountsDataSizeLimit,
    priorityFeeLamports,
    heapSize,
  } = config ?? {};
  if (!computeUnitLimit || computeUnitLimit > MAX_COMPUTE_UNIT_LIMIT) {
    throw badTransaction(
      `The transaction must set a compute unit limit of at most ${MAX_COMPUTE_UNIT_LIMIT}`
    );
  }
  if (
    !loadedAccountsDataSizeLimit ||
    loadedAccountsDataSizeLimit > MAX_LOADED_ACCOUNTS_DATA_SIZE
  ) {
    throw badTransaction(
      `The transaction must set a loaded accounts data size limit of at most ${MAX_LOADED_ACCOUNTS_DATA_SIZE} bytes`
    );
  }
  // Bench pays the fee, and its pages set no priority fee on a pull-key
  // change: a member's own client can't make Bench pay one (decided
  // 2026-11-13, step 10; the close alone carries a fee, Bench's own, since
  // 2026-11-30).
  if (priorityFeeLamports !== undefined)
    throw badTransaction(
      "Bench pays this transaction's fee, so it carries no priority fee"
    );
  if (heapSize !== undefined)
    throw badTransaction("A pull-key change doesn't need a larger heap");
}

/**
 * Bench's approval of a key as a transaction carries it, its terms checked
 * (checkPullKeyTransaction): the signing key, the signature and the 126-byte
 * message the precompile verifies, and the expiry the message names. Who
 * signed it, whether it is still current and whether its signature verifies
 * are the relay's to check next (`checkBenchApproval`).
 */
export type CarriedKeyApproval = {
  signer: Address;
  signature: SignatureBytes;
  message: Uint8Array;
  expiresAt: bigint;
};

/**
 * Checks that a transaction is exactly one pull-key change for the expected
 * member: a version 1 message a cluster can read as kit does
 * (`malformedV1Message`), paid by bench_payer, whose config sets both
 * resource limits within the caps; for the first key and a replacement,
 * Bench's approval of the key (one Ed25519 instruction); the passkey checks
 * (secp256r1 instructions of one signature each); then one Bench pull-key
 * instruction with exactly the expected accounts.
 * Nothing else, ComputeBudget instructions included. The only signers are
 * bench_payer and, except for cancelling a recovery, the member's wallet.
 * Bench's approval must verify exactly one signature, all of it inside the
 * instruction, over a key approval for this program, the member's wallet,
 * the key the instruction registers and its step (approval.rs:
 * check_key_approval_message). Returns which change it is, whether the
 * wallet signs it, its recent blockhash, and the approval it carries (null
 * for a change that takes none).
 */
export function checkPullKeyTransaction(
  transaction: Transaction,
  expected: ExpectedAccounts,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): {
  action: PullKeyAction;
  ownerSigns: boolean;
  blockhash: Blockhash;
  approval: CarriedKeyApproval | null;
  /** The passkey approvals' own expiries (Shape.passkeyExpiries), which the relay holds to the chain's clock. */
  passkeyExpiries: readonly bigint[];
} {
  // A version 1 message a cluster reads as kit does, or nothing
  // (../chain/v1-message.ts: decodeV1Message).
  const compiled = decodeV1Message(transaction, badTransaction);
  let message;
  try {
    message = decompileTransactionMessage(compiled);
  } catch {
    throw badTransaction("The transaction message can't be read");
  }

  const accounts = compiled.staticAccounts;
  const {
    numSignerAccounts,
    numReadonlySignerAccounts,
    numReadonlyNonSignerAccounts,
  } = compiled.header;
  if (accounts[0] !== expected.benchPayer)
    throw badTransaction("The fee payer must be Bench's payer");
  checkBudget(message.config);

  // Bench's approval where the change takes one, the passkey checks, then
  // exactly one Bench instruction, last. Each check verifies exactly one
  // signature, as the program requires (approval.rs, passkey.rs:
  // own_signature): every signature in it costs bench_payer a fee.
  const instructions = message.instructions;
  let i = 0;
  const approvals: Instruction[] = [];
  while (
    i < instructions.length &&
    instructions[i].programAddress === ED25519_PROGRAM_ADDRESS
  ) {
    approvals.push(instructions[i]);
    i += 1;
  }
  let passkeySignatures = 0;
  while (
    i < instructions.length &&
    instructions[i].programAddress === SECP256R1_PROGRAM_ADDRESS
  ) {
    if (instructions[i].accounts?.length)
      throw badTransaction("A secp256r1 instruction has accounts");
    if (instructions[i].data?.[0] !== 1)
      throw badTransaction("A passkey check must verify exactly one signature");
    passkeySignatures += 1;
    i += 1;
  }
  if (
    i !== instructions.length - 1 ||
    instructions[i].programAddress !== programAddress
  ) {
    throw badTransaction(
      "The transaction must end with exactly one Bench instruction, after Bench's approval and its passkey checks"
    );
  }
  const benchInstruction = instructions[i];
  const data = benchInstruction.data ?? new Uint8Array();
  const shape = SHAPES.find((candidate) =>
    startsWith(data, candidate.discriminator)
  );
  if (!shape)
    throw badTransaction("The Bench instruction isn't a pull-key change");
  try {
    const [, end] = shape.data().read(data, 0);
    if (end !== data.length) throw new Error("trailing bytes");
  } catch {
    throw badTransaction(
      `The ${shape.action} instruction's data can't be read`
    );
  }
  if (passkeySignatures !== shape.passkeySignatures) {
    throw badTransaction(
      `${shape.action} needs exactly ${shape.passkeySignatures} passkey check(s) directly before it`
    );
  }
  const approvalCheck = approvalCheckOf(approvals, shape);

  // The accounts: the member's wallet and PDA from the database, nothing else.
  const want = shape.accounts(expected);
  const got = (benchInstruction.accounts ?? []).map((meta) => meta.address);
  if (got.length !== want.length)
    throw badTransaction(
      `The ${shape.action} instruction has unexpected accounts`
    );
  want.forEach((account, position) => {
    if (got[position] === account) return;
    if (account === expected.wallet || account === expected.pullKeys) {
      throw new RelayError(
        "wrong_wallet",
        "The transaction is for another wallet than the member's"
      );
    }
    throw badTransaction(
      `The ${shape.action} instruction has unexpected accounts`
    );
  });

  const allowed = new Set<Address>([
    ...want,
    expected.benchPayer,
    programAddress,
    SECP256R1_PROGRAM_ADDRESS,
    ...(shape.benchApproval ? [ED25519_PROGRAM_ADDRESS] : []),
  ]);
  if (accounts.some((account) => !allowed.has(account))) {
    throw badTransaction(
      "The transaction names accounts a pull-key change doesn't use"
    );
  }

  const signers = accounts.slice(0, numSignerAccounts);
  const expectedSigners = shape.ownerSigns
    ? [expected.benchPayer, expected.wallet]
    : [expected.benchPayer];
  if (
    signers.length !== expectedSigners.length ||
    !expectedSigners.every((signer) => signers.includes(signer))
  ) {
    throw badTransaction("The transaction has unexpected signers");
  }
  const writable = accounts.filter((_, index) =>
    index < numSignerAccounts
      ? index < numSignerAccounts - numReadonlySignerAccounts
      : index < accounts.length - numReadonlyNonSignerAccounts
  );
  if (
    writable.some(
      (account) =>
        account !== expected.benchPayer && account !== expected.pullKeys
    )
  ) {
    throw badTransaction(
      "Only Bench's payer and the member's pull-keys account may be writable"
    );
  }

  return {
    action: shape.action,
    ownerSigns: shape.ownerSigns,
    passkeyExpiries: shape.passkeyExpiries(data),
    // A recent blockhash: the first instruction is Bench's approval or a
    // passkey check, never the nonce advance a durable nonce would need.
    blockhash: compiled.lifetimeToken as Blockhash,
    approval:
      approvalCheck &&
      carriedApproval(
        approvalCheck,
        shape,
        data,
        expected.wallet,
        programAddress
      ),
  };
}

/**
 * The Ed25519 instruction that carries Bench's approval, from those that
 * come first (`approvals`): exactly one, without accounts, where `shape`
 * takes one; none where it doesn't.
 */
function approvalCheckOf(
  approvals: readonly Instruction[],
  shape: Shape
): Instruction | null {
  if (!shape.benchApproval) {
    if (approvals.length)
      throw badTransaction(`${shape.action} takes no approval of Bench's`);
    return null;
  }
  if (approvals.length === 0)
    throw new RelayError(
      "missing_approval",
      `${shape.action} needs Bench's approval of the passkey directly before its proof`
    );
  if (approvals.length > 1)
    throw badTransaction(
      `${shape.action} takes exactly one approval of Bench's`
    );
  const [check] = approvals;
  if (check.accounts?.length)
    throw badTransaction("Bench's approval check has accounts");
  return check;
}

/**
 * Bench's approval as `check` carries it, its terms held to the change:
 * exactly one signature, all inside the instruction; a key approval of this
 * program, for the member's `wallet`, the key the instruction's `data`
 * registers and the shape's step.
 */
function carriedApproval(
  check: Instruction,
  shape: Shape,
  data: ReadonlyUint8Array,
  wallet: Address,
  programAddress: Address
): CarriedKeyApproval {
  const wanted = shape.benchApproval!;
  const signed = readApprovalInstruction(check.data ?? new Uint8Array());
  if (!signed)
    throw badApproval("Bench's approval check isn't one signature of its own");
  const terms = readKeyApprovalMessage(signed.message);
  if (!terms) throw badApproval("The approval isn't Bench's approval of a key");
  if (terms.programId !== programAddress)
    throw badApproval("The approval is for another program");
  if (terms.owner !== wallet)
    throw badApproval("The approval is for another wallet");
  if (!sameKey(terms.key, Uint8Array.from(wanted.key(data))))
    throw badApproval("The approval is for another passkey");
  if (terms.step !== wanted.step)
    throw badApproval("The approval is for another step");
  return { ...signed, expiresAt: terms.expiresAt };
}

/** The RPC calls the relay makes; tests replace them. */
export type RelayRpc = {
  simulate(transaction: Base64EncodedWireTransaction): Promise<{
    err: unknown;
    logs: readonly string[] | null;
  }>;
  send(transaction: Base64EncodedWireTransaction): Promise<void>;
  /** `timeoutMs`: what is left of the caller's own time, where it has less than a confirmation's. */
  confirm(
    signature: Signature,
    options?: { timeoutMs?: number }
  ): Promise<{ err: unknown }>;
};

export type RelayDependencies = {
  /** The member's wallet from the database (wallets.ts). */
  memberWallet(memberId: string): Promise<Address | null>;
  /** Fee payer of every pull-key change; signs in the relay only, after the simulation. */
  benchPayer: MessageSigner;
  rpc: RelayRpc;
  /**
   * The address of Bench's approval key (approval-signer.ts:
   * approvalSigner), which must have signed the approval a first key and a
   * replacement carry. Asked only for those two, once the transaction is
   * checked: a cancel never waits on it.
   */
  approvalSigner(): Promise<Address>;
  /**
   * The chain's clock now, in Unix seconds (pull-key-approval.ts:
   * chainClock): the approval of a first key or a replacement must be
   * current by it and last at most 300 seconds more, as the program holds
   * it to its own clock; and every change's passkey approvals must stay
   * current PASSKEY_EXPIRY_MARGIN seconds past it (H-15).
   */
  chainTime(): Promise<bigint>;
  /**
   * This server's clock, in Unix seconds (default: its own, Date.now).
   * Bench's approval must also last at most 300 seconds more by it: an RPC
   * whose clock runs ahead can't make an approval valid for hours (the
   * second review's H-35). It refuses no skew of its own, so an honest
   * chain clock that runs behind still works.
   */
  serverTime?: () => bigint;
  /** Rate limit per member. */
  allow(memberId: string): boolean;
  /**
   * One relayed change per member at a time (rate-limit.ts:
   * pullKeyRelayInFlight): `begin` answers false while an earlier one of
   * theirs hasn't ended, and `end` releases it. A passkey approves a change
   * against the wallet's counter, so changes posted at once would all pass
   * the same simulation, and all but one would land refused, each at
   * Bench's fee.
   */
  inFlight?: {
    begin(memberId: string): boolean;
    end(memberId: string): void;
  };
  /**
   * Dev builds only, for dev members only: signs as a dev member when the
   * browser sent no member signature. Signed-in members always sign in their
   * browser, through Turnkey, so the route never passes this for them.
   */
  signAsMember?: (
    memberId: string,
    wallet: Address,
    message: ReadonlyUint8Array
  ) => Promise<SignatureBytes>;
  /**
   * Whether the member has finished signing up and accepted the terms as
   * they stand now: Bench pays the rent of a first passkey's account, so it
   * sets one up only after both steps (decided 2026-11-12). Asked before a
   * first passkey only (`registerPullKey`), once the transaction is checked
   * and before anything is signed, simulated or sent. Starting or stopping a
   * replacement protects a pull: nothing is asked for it. A database that
   * can't be read throws, which is no
   * refusal. The route passes this for signed-in members; without it nothing
   * is asked (dev members).
   */
  isSetUp?: (memberId: string) => Promise<boolean>;
  /**
   * Bench's payer budget (the verification round's N-07; payer-budget.ts):
   * asked once the change passed its simulation and before Bench's payer
   * signs, for a first key (its account's rent and fees) and a replacement
   * (its fees). Never for a cancel, which protects a pull. Without it
   * nothing is asked (tests that don't need it).
   */
  payerBudget?: Pick<PayerBudget, "reserve">;
  programAddress?: Address;
};

/**
 * Checks, simulates, signs, sends and confirms one member's pull-key
 * transaction. One change per member goes through here at a time
 * (`deps.inFlight`): a second one meanwhile is refused as "change_pending"
 * before anything is read.
 */
export async function relayPullKeyTransaction(
  request: { memberId: string; transaction: string },
  deps: RelayDependencies
): Promise<{ action: PullKeyAction; signature: Signature }> {
  if (!deps.allow(request.memberId)) {
    throw new RelayError(
      "rate_limited",
      "Too many pull-key requests; try again in a few minutes"
    );
  }
  const wallet = await deps.memberWallet(request.memberId);
  if (!wallet)
    throw new RelayError("unknown_member", "No member with a wallet");
  if (deps.inFlight && !deps.inFlight.begin(request.memberId))
    throw new RelayError(
      "change_pending",
      "A change of your passkeys is on its way. Wait until it has landed, then look at your passkeys"
    );
  try {
    return await relayOwnChange(request, wallet, deps);
  } finally {
    deps.inFlight?.end(request.memberId);
  }
}

/**
 * What the relay checks of Bench's approval besides its terms (those are
 * checkPullKeyTransaction's): signed with Bench's approval key, current by
 * the chain's clock and valid for at most MAX_KEY_APPROVAL_LIFETIME seconds
 * more, as the program requires (approval.rs: check_key_approval_expiry),
 * and its signature valid.
 */
async function checkBenchApproval(
  approval: CarriedKeyApproval,
  now: bigint,
  deps: Pick<RelayDependencies, "approvalSigner" | "serverTime">
): Promise<void> {
  let signer: Address;
  try {
    signer = await deps.approvalSigner();
  } catch {
    throw new RelayError(
      "approval_unavailable",
      "Bench can't check its approval of the passkey right now; nothing was sent"
    );
  }
  if (approval.signer !== signer)
    throw badApproval("The approval isn't signed with Bench's approval key");
  // Current a margin past the chain's clock: it must still be when a block
  // takes the change (H-15).
  if (approval.expiresAt < now + PASSKEY_EXPIRY_MARGIN)
    throw new RelayError(
      "approval_expired",
      "Bench's approval of the passkey has expired; ask for a new one"
    );
  if (approval.expiresAt > now + BigInt(MAX_KEY_APPROVAL_LIFETIME))
    throw badApproval("The approval is valid for too long");
  // And by this server's clock: a chain clock that runs ahead mustn't
  // stretch it (H-35).
  const serverNow = (deps.serverTime ?? serverClock)();
  if (approval.expiresAt > serverNow + BigInt(MAX_KEY_APPROVAL_LIFETIME))
    throw badApproval("The approval is valid for too long by Bench's clock");
  if (!(await isApprovalSignatureValid(approval)))
    throw badApproval("The approval's signature is invalid");
}

/** This server's clock in Unix seconds. */
const serverClock = () => BigInt(Math.floor(Date.now() / 1000));

/** The chain's clock, or `approval_unavailable`: nothing is sent without it. */
async function chainNowOf(
  deps: Pick<RelayDependencies, "chainTime">
): Promise<bigint> {
  try {
    return await deps.chainTime();
  } catch {
    throw new RelayError(
      "approval_unavailable",
      "The chain's clock can't be read right now, so the passkey's approval can't be checked; nothing was sent"
    );
  }
}

/** The relay itself, for the member's own `wallet` (relayPullKeyTransaction). */
/**
 * Asks Bench's payer budget for what this change costs Bench's payer
 * (N-07): `over_budget` where the day's total or the member's own amount
 * leaves no room, or the budget can't be read. A cancel isn't asked.
 */
async function payForChange(
  action: PullKeyAction,
  memberId: string,
  budget: Pick<PayerBudget, "reserve">
): Promise<void> {
  const ask =
    action === "registerPullKey"
      ? { kind: "first_pull_key" as const, lamports: PAYER_COSTS.firstPullKey }
      : action === "startPullKeyRecovery"
        ? {
            kind: "pull_key_change" as const,
            lamports: PAYER_COSTS.pullKeyChange,
          }
        : null;
  if (!ask) return;
  let verdict: string;
  try {
    verdict = await budget.reserve(ask.kind, memberId, ask.lamports);
  } catch {
    verdict = "unreadable";
  }
  if (verdict !== "ok")
    throw new RelayError(
      "over_budget",
      "Bench has paid for as many pull-key changes as it can today; nothing was signed"
    );
}

async function relayOwnChange(
  request: { memberId: string; transaction: string },
  wallet: Address,
  deps: RelayDependencies
): Promise<{ action: PullKeyAction; signature: Signature }> {
  const transaction = decodeWireTransaction(request.transaction);
  const programAddress = deps.programAddress ?? BENCH_PROGRAM_ADDRESS;
  const [[global], [pullKeys]] = await Promise.all([
    findGlobalPda({ programAddress }),
    findPullKeysPda({ owner: wallet }, { programAddress }),
  ]);
  const { action, ownerSigns, blockhash, approval, passkeyExpiries } =
    checkPullKeyTransaction(
      transaction,
      { benchPayer: deps.benchPayer.address, wallet, global, pullKeys },
      programAddress
    );
  // Every approval it carries still current a margin past the chain's
  // clock: one about to run out would pass the simulation and fail on-chain
  // at Bench's fee (H-15).
  const chainNow = await chainNowOf(deps);
  if (
    passkeyExpiries.some(
      (expiresAt) => expiresAt < chainNow + PASSKEY_EXPIRY_MARGIN
    )
  )
    throw new RelayError(
      "passkey_approval_expired",
      "The passkey's approval runs out too soon to land; approve the change again"
    );
  if (approval) await checkBenchApproval(approval, chainNow, deps);

  // A first passkey only after both steps of the sign-up.
  if (
    action === "registerPullKey" &&
    deps.isSetUp &&
    !(await deps.isSetUp(request.memberId))
  )
    throw new RelayError("not_set_up", "Finish signing up first");

  const signatures = { ...transaction.signatures };
  if (ownerSigns) {
    if (!signatures[wallet] && deps.signAsMember) {
      try {
        signatures[wallet] = await deps.signAsMember(
          request.memberId,
          wallet,
          transaction.messageBytes
        );
      } catch {
        throw badTransaction("The member's signature is missing");
      }
    }
    const sent = signatures[wallet];
    if (!sent) throw badTransaction("The member's signature is missing");
    // Checked here, the dev signer's too: the simulation checks no
    // signature (relay-rpc.ts).
    const valid = await verifySignature(
      await getPublicKeyFromAddress(wallet),
      sent,
      transaction.messageBytes
    );
    if (!valid) throw badTransaction("The member's signature is invalid");
  }

  // Simulated as the member signed it: bench_payer signs only what passed,
  // and no RPC holds a fully signed change that Bench decided not to send.
  let simulation;
  try {
    simulation = await deps.rpc.simulate(
      getBase64EncodedWireTransaction({ ...transaction, signatures })
    );
  } catch {
    throw new RelayError(
      "simulation_unavailable",
      "The RPC didn't answer the simulation; nothing was sent"
    );
  }
  if (simulation.err) {
    throw new RelayError(
      "simulation_failed",
      "The transaction failed in simulation",
      simulation.logs ?? undefined
    );
  }

  if (deps.payerBudget)
    await payForChange(action, request.memberId, deps.payerBudget);

  const payerSignature = await deps.benchPayer.sign(
    new Uint8Array(transaction.messageBytes)
  );
  // Checked here, since no RPC verifies it before the send: a change with a
  // bad signature would never land, and the member would wait for nothing.
  if (
    !(await verifySignature(
      await getPublicKeyFromAddress(deps.benchPayer.address),
      payerSignature,
      transaction.messageBytes
    ))
  )
    throw new RelayError("send_failed", "Bench's payer couldn't sign");
  signatures[deps.benchPayer.address] = payerSignature;
  const signed: Transaction = { ...transaction, signatures };
  const wire = getBase64EncodedWireTransaction(signed);
  const signature = getSignatureFromTransaction(signed);
  // From here on it may land, whatever the relay answers.
  const sent: SentPullKeyChange = { action, signature, blockhash };
  try {
    await deps.rpc.send(wire);
  } catch {
    throw new RelayError(
      "send_failed",
      "Sending the transaction failed; it may have reached the network",
      undefined,
      sent
    );
  }
  let confirmation;
  try {
    confirmation = await deps.rpc.confirm(signature);
  } catch {
    throw new RelayError(
      "not_confirmed",
      "The transaction was sent, and wasn't confirmed in time; it may still land",
      undefined,
      sent
    );
  }
  if (confirmation.err)
    throw new RelayError(
      "failed_on_chain",
      "The pull-key change landed, and the program refused it; nothing changed"
    );
  return { action, signature };
}

// ------------------------------------------- a change that may still land

/**
 * What the relay's route asks the RPC about a change it handed on without
 * seeing it land (relay-rpc.ts; tests replace it). Each request has a time
 * limit of its own, and `timeoutMs` at the most where that is shorter.
 */
export type RelayStatusRpc = {
  /**
   * The signature's status: null while the cluster doesn't know it;
   * `confirmed` at "confirmed" or later, with the transaction's error.
   * `searchHistory`: the node's history too, not only its recent statuses.
   */
  signatureStatus(
    signature: Signature,
    options?: {
      searchHistory?: boolean;
      timeoutMs?: number;
      /** An answer from a node behind this slot is no answer: it throws (relay-rpc.ts: RelayBehindError). */
      minContextSlot?: bigint;
    }
  ): Promise<{ confirmed: boolean; err: unknown } | null>;
  /**
   * Whether a transaction with this blockhash can still land, at
   * "confirmed". With `minContextSlot`, an answer from a node behind it is
   * no answer: it throws (relay-rpc.ts: RelayBehindError).
   */
  blockhashValid(
    blockhash: Blockhash,
    options?: { timeoutMs?: number; minContextSlot?: bigint }
  ): Promise<boolean>;
  /**
   * The same, with the slot the node answered at (relay-rpc.ts). With it, the
   * last look after a "no longer valid" is held to that slot: a node behind
   * it may not have the block that took the change yet (the verification
   * round's N-22, as H-17 did for the pull and the close). Without it (a
   * stub), the last look is a single one, held to nothing.
   */
  blockhashValidAt?(
    blockhash: Blockhash,
    options?: { timeoutMs?: number }
  ): Promise<{ valid: boolean; slot: bigint }>;
};

/** How long a change that may still land is followed, in all: about two minutes. */
export const FOLLOW_LIMIT_MS = 120_000;
/** The pause between two looks at it. */
export const FOLLOW_POLL_INTERVAL_MS = 5_000;
/**
 * Once its blockhash has run out, the last look comes this much later: a
 * block may have taken it just before, and not every node of the RPC may
 * have that block yet.
 */
export const FOLLOW_EXPIRY_GRACE_MS = 2_500;
/**
 * After a "no longer valid", a last look that got no answer from a node far
 * enough on, or saw the change without its confirmation, is made again this
 * much later, while there is time.
 */
export const FOLLOW_LAST_LOOK_INTERVAL_MS = 1_000;

/**
 * Where a change that may still land ended up:
 * - `landed`: it landed, and the program took it;
 * - `failed_on_chain`: it landed, and the program refused it;
 * - `expired`: its blockhash ran out, and the cluster doesn't know it: it
 *   never landed, and can't any more;
 * - `unknown`: the RPC didn't say in time.
 */
export type FollowOutcome =
  "landed" | "failed_on_chain" | "expired" | "unknown";

/**
 * Follows a change the relay handed to the RPC without seeing it land: looks
 * at its signature's status every 5 seconds until it is confirmed, or its
 * blockhash is no longer valid. Then a last look, 2.5 seconds later and in
 * the node's history too, says whether it landed. After about two minutes in
 * all (`FOLLOW_LIMIT_MS`) it gives up, whatever the RPC said by then.
 *
 * The last look is held to the slot at which the blockhash was seen no
 * longer valid (the verification round's N-22): only a node that has reached
 * it can say that no block took the change. A node behind it is no answer,
 * and so is a change seen without its confirmation: the last look is made
 * again every second while there is time, and ends "unknown" when there is
 * none.
 *
 * Every request is limited to the time that is left: no request outlasts
 * the two minutes. A look that fails or gets no answer says nothing about
 * the change: the looks go on. Never throws, and logs nothing; the RPC's
 * errors stay here (their text could name the RPC's URL, which may carry
 * an API key).
 */
export async function followSentChange(
  change: Pick<SentPullKeyChange, "signature" | "blockhash">,
  rpc: RelayStatusRpc,
  clock: {
    /** Milliseconds; default `Date.now`. */
    now?: () => number;
    /** Default: a timer. */
    sleep?: (ms: number) => Promise<void>;
  } = {}
): Promise<FollowOutcome> {
  const now = clock.now ?? Date.now;
  const sleep =
    clock.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const deadline = now() + FOLLOW_LIMIT_MS;
  const left = () => deadline - now();
  /** One request within the time that is left: its answer, or undefined for none. */
  async function look<T>(
    ask: (timeoutMs: number) => Promise<T>
  ): Promise<T | undefined> {
    const timeoutMs = left();
    if (timeoutMs <= 0) return undefined;
    try {
      return await ask(timeoutMs);
    } catch {
      return undefined;
    }
  }
  const ended = (status: { err: unknown }): FollowOutcome =>
    status.err ? "failed_on_chain" : "landed";

  /** The blockhash's validity, and the slot a node said so at where the RPC tells it. */
  const validity = (
    timeoutMs: number
  ): Promise<{ valid: boolean; slot: bigint | undefined }> =>
    rpc.blockhashValidAt
      ? rpc.blockhashValidAt(change.blockhash, { timeoutMs })
      : rpc
          .blockhashValid(change.blockhash, { timeoutMs })
          .then((valid) => ({ valid, slot: undefined }));

  for (;;) {
    const status = await look((timeoutMs) =>
      rpc.signatureStatus(change.signature, { timeoutMs })
    );
    if (status?.confirmed) return ended(status);
    const valid = await look(validity);
    if (valid?.valid === false) {
      // No block can take it any more. Whether one did is asked of a node
      // that has reached the slot that said so.
      const at = valid.slot;
      await sleep(Math.max(0, Math.min(FOLLOW_EXPIRY_GRACE_MS, left())));
      for (;;) {
        const last = await look((timeoutMs) =>
          rpc.signatureStatus(change.signature, {
            searchHistory: true,
            timeoutMs,
            ...(at === undefined ? {} : { minContextSlot: at }),
          })
        );
        if (last?.confirmed) return ended(last);
        if (last === null) return "expired";
        // Held to nothing (a stub without the slot): one look, as before.
        // Seen but not confirmed, or no answer: what became of it isn't
        // known.
        if (at === undefined) return "unknown";
        // A node behind that slot, no answer, or seen but not confirmed:
        // looked at again while there is time.
        if (left() <= FOLLOW_LAST_LOOK_INTERVAL_MS) return "unknown";
        await sleep(FOLLOW_LAST_LOOK_INTERVAL_MS);
      }
    }
    // Another round, if there is time for it.
    if (left() <= FOLLOW_POLL_INTERVAL_MS) return "unknown";
    await sleep(FOLLOW_POLL_INTERVAL_MS);
  }
}
