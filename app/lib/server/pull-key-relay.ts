import "server-only";
import {
  address,
  decompileTransactionMessage,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getCompiledTransactionMessageEncoder,
  getPublicKeyFromAddress,
  getSignatureFromTransaction,
  getTransactionDecoder,
  getTransactionEncoder,
  V1_TRANSACTION_SIZE_LIMIT,
  verifySignature,
  type Address,
  type Base64EncodedWireTransaction,
  type Decoder,
  type ReadonlyUint8Array,
  type Signature,
  type SignatureBytes,
  type Transaction,
  type V1TransactionConfig,
} from "@solana/kit";
import {
  ADD_PULL_KEY_DISCRIMINATOR,
  BENCH_PROGRAM_ADDRESS,
  CANCEL_PULL_KEY_RECOVERY_DISCRIMINATOR,
  REGISTER_PULL_KEY_DISCRIMINATOR,
  REMOVE_PULL_KEY_DISCRIMINATOR,
  START_PULL_KEY_RECOVERY_DISCRIMINATOR,
  findGlobalPda,
  findPullKeysPda,
  getAddPullKeyInstructionDataDecoder,
  getCancelPullKeyRecoveryInstructionDataDecoder,
  getRegisterPullKeyInstructionDataDecoder,
  getRemovePullKeyInstructionDataDecoder,
  getStartPullKeyRecoveryInstructionDataDecoder,
} from "@/app/generated/bench";
import type { MessageSigner } from "./bench-payer";

/**
 * Relays a member's pull-key transaction (docs/connections-and-approvals.md,
 * Wallet authority): the browser builds it, Bench checks that it's exactly one
 * pull-key change for the member's own wallet, adds bench_payer's signature,
 * then simulates, sends and confirms it. Bench pays the fee and rent, so the
 * check is strict: nothing else can ride along on Bench's payer.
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

/** The size limit of a version 1 transaction, in bytes. */
export const MAX_TRANSACTION_SIZE = V1_TRANSACTION_SIZE_LIMIT;
/**
 * Caps on a relayed transaction's budget, which a version 1 transaction states in
 * its message config (never in ComputeBudget instructions, which are no-ops on
 * v1). Both limits are required: on v1 an unset limit means zero, not a default.
 */
export const MAX_COMPUTE_UNIT_LIMIT = 200_000;
/**
 * Loaded account data: Bench's program (about 805 KB since step 6) and a few
 * small accounts. The program has about 240 KB left to grow before this cap,
 * and the 1 MiB limits of deposits and ticket closes, must be raised.
 */
export const MAX_LOADED_ACCOUNTS_DATA_SIZE = 1024 * 1024;
/**
 * The total priority fee bench_payer may pay, in lamports (v1 states a total,
 * not a price per compute unit). Optional: the browser sets none for now.
 */
export const MAX_PRIORITY_FEE_LAMPORTS = 20_000n;

export type PullKeyAction =
  | "registerPullKey"
  | "addPullKey"
  | "removePullKey"
  | "startPullKeyRecovery"
  | "cancelPullKeyRecovery";

export type RelayErrorCode =
  | "bad_request"
  | "forbidden"
  | "signed_out"
  | "not_in_network"
  | "unknown_member"
  | "bad_transaction"
  | "wrong_wallet"
  | "rate_limited"
  | "simulation_failed"
  | "send_failed";

export const STATUS: Record<RelayErrorCode, number> = {
  bad_request: 400,
  forbidden: 403,
  signed_out: 401,
  not_in_network: 403,
  unknown_member: 404,
  bad_transaction: 400,
  wrong_wallet: 403,
  rate_limited: 429,
  simulation_failed: 422,
  send_failed: 502,
};

export class RelayError extends Error {
  readonly status: number;
  constructor(
    readonly code: RelayErrorCode,
    message: string,
    readonly logs?: readonly string[]
  ) {
    super(message);
    this.name = "RelayError";
    this.status = STATUS[code];
  }
}

const badTransaction = (message: string) =>
  new RelayError("bad_transaction", message);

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
  data: () => Decoder<unknown>;
  /** The instruction's accounts, in order. */
  accounts: (expected: ExpectedAccounts) => readonly Address[];
};

const keyChangeAccounts = (e: ExpectedAccounts) => [
  e.wallet,
  e.global,
  e.pullKeys,
  INSTRUCTIONS_SYSVAR_ADDRESS,
];

const SHAPES: readonly Shape[] = [
  {
    action: "registerPullKey",
    discriminator: REGISTER_PULL_KEY_DISCRIMINATOR,
    passkeySignatures: 1,
    ownerSigns: true,
    data: getRegisterPullKeyInstructionDataDecoder,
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
    action: "addPullKey",
    discriminator: ADD_PULL_KEY_DISCRIMINATOR,
    passkeySignatures: 2,
    ownerSigns: true,
    data: getAddPullKeyInstructionDataDecoder,
    accounts: keyChangeAccounts,
  },
  {
    action: "removePullKey",
    discriminator: REMOVE_PULL_KEY_DISCRIMINATOR,
    passkeySignatures: 1,
    ownerSigns: true,
    data: getRemovePullKeyInstructionDataDecoder,
    accounts: keyChangeAccounts,
  },
  {
    action: "startPullKeyRecovery",
    discriminator: START_PULL_KEY_RECOVERY_DISCRIMINATOR,
    passkeySignatures: 1,
    ownerSigns: true,
    data: getStartPullKeyRecoveryInstructionDataDecoder,
    accounts: keyChangeAccounts,
  },
  {
    action: "cancelPullKeyRecovery",
    discriminator: CANCEL_PULL_KEY_RECOVERY_DISCRIMINATOR,
    passkeySignatures: 1,
    ownerSigns: false,
    data: getCancelPullKeyRecoveryInstructionDataDecoder,
    accounts: (e) => [e.global, e.pullKeys, INSTRUCTIONS_SYSVAR_ADDRESS],
  },
];

const startsWith = (data: ReadonlyUint8Array, prefix: ReadonlyUint8Array) =>
  data.length >= prefix.length && prefix.every((byte, i) => data[i] === byte);

/** Reads a base64 wire transaction, refusing anything that isn't one. */
export function decodeWireTransaction(base64: string): Transaction {
  let bytes: ReadonlyUint8Array;
  try {
    bytes = getBase64Encoder().encode(base64);
  } catch {
    throw badTransaction("The transaction isn't base64");
  }
  if (bytes.length > MAX_TRANSACTION_SIZE)
    throw badTransaction("The transaction is too large");
  let transaction: Transaction;
  try {
    transaction = getTransactionDecoder().decode(bytes);
  } catch {
    throw badTransaction("The transaction can't be read");
  }
  // Byte for byte what was sent: a version 1 transaction ends with its
  // signatures, so trailing bytes wouldn't show up in the message.
  if (!sameBytes(getTransactionEncoder().encode(transaction), bytes))
    throw badTransaction("The transaction has unexpected bytes");
  return transaction;
}

const sameBytes = (a: ReadonlyUint8Array, b: ReadonlyUint8Array) =>
  a.length === b.length && a.every((byte, i) => byte === b[i]);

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
  if (
    priorityFeeLamports !== undefined &&
    priorityFeeLamports > MAX_PRIORITY_FEE_LAMPORTS
  ) {
    throw badTransaction(
      `The priority fee may be at most ${MAX_PRIORITY_FEE_LAMPORTS} lamports`
    );
  }
  if (heapSize !== undefined)
    throw badTransaction("A pull-key change doesn't need a larger heap");
}

/**
 * Checks that a transaction is exactly one pull-key change for the expected
 * member: a version 1 message paid by bench_payer, whose config sets both
 * resource limits within the caps; the passkey checks (secp256r1 instructions);
 * then one Bench pull-key instruction with exactly the expected accounts.
 * Nothing else, ComputeBudget instructions included. The only signers are
 * bench_payer and, except for cancelling a recovery, the member's wallet.
 */
export function checkPullKeyTransaction(
  transaction: Transaction,
  expected: ExpectedAccounts,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): { action: PullKeyAction; ownerSigns: boolean } {
  let compiled;
  try {
    compiled = getCompiledTransactionMessageDecoder().decode(
      transaction.messageBytes
    );
  } catch {
    throw badTransaction("The transaction message can't be read");
  }
  if (
    !sameBytes(
      getCompiledTransactionMessageEncoder().encode(compiled),
      transaction.messageBytes
    )
  ) {
    throw badTransaction("The transaction message has unexpected bytes");
  }
  if (compiled.version !== 1) {
    throw badTransaction("Only version 1 transactions are relayed");
  }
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

  // The passkey checks, then exactly one Bench instruction, last.
  const instructions = message.instructions;
  let i = 0;
  let passkeySignatures = 0;
  while (
    i < instructions.length &&
    instructions[i].programAddress === SECP256R1_PROGRAM_ADDRESS
  ) {
    if (instructions[i].accounts?.length)
      throw badTransaction("A secp256r1 instruction has accounts");
    passkeySignatures += 1;
    i += 1;
  }
  if (
    i !== instructions.length - 1 ||
    instructions[i].programAddress !== programAddress
  ) {
    throw badTransaction(
      "The transaction must end with exactly one Bench instruction, after its passkey checks"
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

  return { action: shape.action, ownerSigns: shape.ownerSigns };
}

/** The RPC calls the relay makes; tests replace them. */
export type RelayRpc = {
  simulate(transaction: Base64EncodedWireTransaction): Promise<{
    err: unknown;
    logs: readonly string[] | null;
  }>;
  send(transaction: Base64EncodedWireTransaction): Promise<void>;
  confirm(signature: Signature): Promise<{ err: unknown }>;
};

export type RelayDependencies = {
  /** The member's wallet from the database (wallets.ts). */
  memberWallet(memberId: string): Promise<Address | null>;
  benchPayer: MessageSigner;
  rpc: RelayRpc;
  /** Rate limit per member. */
  allow(memberId: string): boolean;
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
  programAddress?: Address;
};

/** Checks, signs, simulates, sends and confirms one member's pull-key transaction. */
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

  const transaction = decodeWireTransaction(request.transaction);
  const programAddress = deps.programAddress ?? BENCH_PROGRAM_ADDRESS;
  const [[global], [pullKeys]] = await Promise.all([
    findGlobalPda({ programAddress }),
    findPullKeysPda({ owner: wallet }, { programAddress }),
  ]);
  const { action, ownerSigns } = checkPullKeyTransaction(
    transaction,
    { benchPayer: deps.benchPayer.address, wallet, global, pullKeys },
    programAddress
  );

  const signatures = { ...transaction.signatures };
  if (ownerSigns) {
    const sent = signatures[wallet];
    if (sent) {
      const valid = await verifySignature(
        await getPublicKeyFromAddress(wallet),
        sent,
        transaction.messageBytes
      );
      if (!valid) throw badTransaction("The member's signature is invalid");
    } else if (deps.signAsMember) {
      try {
        signatures[wallet] = await deps.signAsMember(
          request.memberId,
          wallet,
          transaction.messageBytes
        );
      } catch {
        throw badTransaction("The member's signature is missing");
      }
    } else {
      throw badTransaction("The member's signature is missing");
    }
  }
  signatures[deps.benchPayer.address] = await deps.benchPayer.sign(
    new Uint8Array(transaction.messageBytes)
  );
  const signed: Transaction = { ...transaction, signatures };
  const wire = getBase64EncodedWireTransaction(signed);

  let simulation;
  try {
    simulation = await deps.rpc.simulate(wire);
  } catch {
    throw new RelayError("send_failed", "The RPC didn't answer the simulation");
  }
  if (simulation.err) {
    throw new RelayError(
      "simulation_failed",
      "The transaction failed in simulation",
      simulation.logs ?? undefined
    );
  }

  const signature = getSignatureFromTransaction(signed);
  try {
    await deps.rpc.send(wire);
  } catch {
    throw new RelayError("send_failed", "Sending the transaction failed");
  }
  let confirmation;
  try {
    confirmation = await deps.rpc.confirm(signature);
  } catch {
    throw new RelayError(
      "send_failed",
      "The transaction wasn't confirmed in time"
    );
  }
  if (confirmation.err)
    throw new RelayError("send_failed", "The transaction landed with an error");
  return { action, signature };
}
