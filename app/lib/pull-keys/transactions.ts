/**
 * The five pull-key transactions, built in the browser and sent unsigned to
 * Bench's relay (`POST /api/pull-keys/relay`), which adds the member's and
 * `bench_payer`'s signatures. Shape (as the relay checks it):
 *
 * - a version 1 message, fee payer `bench_payer`, a recent blockhash
 * - both resource limits in the message config (v1 budgets zero for an unset
 *   limit), measured by simulation plus headroom; no ComputeBudget instructions
 * - for register and start recovery, Bench's approval of the new key first
 *   (an Ed25519 check, since 2026-11-26: POST /api/pull-keys/approval)
 * - the secp256r1 check(s), then exactly one Bench instruction:
 *   register 1 (the new key's proof), add 2 (a registered key's approval, then
 *   the new key's proof), remove / start recovery / cancel recovery 1
 * - signers: `bench_payer` and the owner's wallet, or only `bench_payer` to cancel
 *
 * The signers are no-op signers, so every signature stays empty here.
 */
import {
  appendTransactionMessageInstructions,
  compileTransaction,
  createNoopSigner,
  createTransactionMessage,
  fillTransactionMessageProvisoryResourceLimits,
  getBase64EncodedWireTransaction,
  getTransactionSize,
  getTransactionSizeLimit,
  isSolanaError,
  pipe,
  SOLANA_ERROR__TRANSACTION__FAILED_WHEN_SIMULATING_TO_ESTIMATE_RESOURCE_LIMITS,
  setTransactionMessageConfig,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Base64EncodedWireTransaction,
  type Blockhash,
  type estimateResourceLimitsFactory,
  type Instruction,
} from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  findPullKeysPda,
  getAddPullKeyInstructionAsync,
  getCancelPullKeyRecoveryInstructionAsync,
  getRegisterPullKeyInstructionAsync,
  getRemovePullKeyInstructionAsync,
  getStartPullKeyRecoveryInstructionAsync,
} from "../../generated/bench";
import {
  ED25519_PROGRAM_ADDRESS,
  getSecp256r1Instruction,
  type SignedPasskeyApproval,
} from "./encoding";

/**
 * Bench's approval of a key for the first key or a replacement, as POST
 * /api/pull-keys/approval answers it: the Ed25519 check's data, signed by
 * Bench's approval key (client.ts holds it to its terms before the wallet
 * signs). The program reads it directly before the new key's proof.
 */
export type BenchKeyApproval = {
  /** The Ed25519 precompile instruction's data. */
  instructionData: Uint8Array;
};

/** Measures a transaction's compute units and loaded account data by simulating it. */
export type EstimateResourceLimits = ReturnType<
  typeof estimateResourceLimitsFactory
>;

/** What every pull-key transaction needs: who pays, whose keys, a recent blockhash and a way to measure the budget. */
export type PullKeyTransactionContext = {
  /** Bench's program, from the relay's config; must be the program this client was generated for. */
  programId: Address;
  /** `bench_payer`: fee payer, and the rent payer of a first registration. */
  benchPayer: Address;
  /** The member's wallet: the owner of the pull keys. */
  owner: Address;
  lifetime: { blockhash: Blockhash; lastValidBlockHeight: bigint };
  /** Kit's `estimateResourceLimitsFactory({ rpc })`; the relay caps what it measures. */
  estimateResourceLimits: EstimateResourceLimits;
};

/** 32 KiB: the block cost model counts loaded account data in pages of this size. */
const DATA_PAGE_BYTES = 32 * 1024;

/** The measured compute units plus headroom (10% and 1,000 units). */
export function computeUnitBudget(measured: number): number {
  return measured + Math.ceil(measured / 10) + 1_000;
}

/** The measured loaded account data, rounded up to the next page: headroom that costs nothing. */
export function loadedDataBudget(measured: number): number {
  return (Math.floor(measured / DATA_PAGE_BYTES) + 1) * DATA_PAGE_BYTES;
}

/** Thrown when an approval's client data makes the transaction too large: approve again. */
export class TransactionTooLargeError extends Error {
  constructor(size: number, limit: number) {
    super(
      `The transaction is ${size} bytes, over the ${limit}-byte limit. Approve with the passkey again.`
    );
    this.name = "TransactionTooLargeError";
  }
}

/**
 * Thrown when the transaction's budget can't be measured, before anything
 * is signed or sent: the program refused it in the simulation (a stale or
 * expired approval, say; `simulated`, and the logs carry the program's
 * reason), or the measuring itself failed (a node that didn't answer).
 */
export class TransactionSimulationError extends Error {
  readonly logs: readonly string[];
  /**
   * Whether the simulation ran and the transaction failed in it (kit's
   * FAILED_WHEN_SIMULATING_TO_ESTIMATE_RESOURCE_LIMITS). False where the
   * measuring itself failed, a request that got no answer included: that
   * says nothing about the change.
   */
  readonly simulated: boolean;
  constructor(error: unknown) {
    const failed = isSolanaError(
      error,
      SOLANA_ERROR__TRANSACTION__FAILED_WHEN_SIMULATING_TO_ESTIMATE_RESOURCE_LIMITS
    );
    const reason =
      failed && error.cause instanceof Error
        ? error.cause.message
        : error instanceof Error
          ? error.message
          : String(error);
    super(`The transaction failed in simulation: ${reason}`, { cause: error });
    this.name = "TransactionSimulationError";
    this.simulated = failed;
    this.logs = failed ? (error.context.logs ?? []) : [];
  }
}

async function build(
  context: PullKeyTransactionContext,
  benchInstruction: (signers: {
    payer: ReturnType<typeof createNoopSigner>;
  }) => Promise<Instruction>,
  checks: readonly SignedPasskeyApproval[],
  /** Bench's approval of the key: first, so directly before the new key's proof. */
  benchApproval?: BenchKeyApproval
): Promise<Base64EncodedWireTransaction> {
  if (context.programId !== BENCH_PROGRAM_ADDRESS) {
    throw new Error(
      `The relay runs program ${context.programId}, but this client was generated for ${BENCH_PROGRAM_ADDRESS}`
    );
  }
  // One no-op signer for bench_payer, used as fee payer and (when registering) rent payer.
  const payer = createNoopSigner(context.benchPayer);
  const instruction = await benchInstruction({ payer });
  const message = pipe(
    createTransactionMessage({ version: 1 }),
    (m) => setTransactionMessageFeePayerSigner(payer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(context.lifetime, m),
    (m) =>
      appendTransactionMessageInstructions(
        [
          ...(benchApproval
            ? [
                {
                  programAddress: ED25519_PROGRAM_ADDRESS,
                  accounts: [],
                  data: benchApproval.instructionData,
                },
              ]
            : []),
          ...checks.map((check) => getSecp256r1Instruction(check.signature)),
          instruction,
        ],
        m
      ),
    // Reserves the config's space, so the simulation measures the final message.
    (m) => fillTransactionMessageProvisoryResourceLimits(m)
  );
  // The limits' values don't change the size, so check it before simulating.
  const draft = compileTransaction(message);
  const size = getTransactionSize(draft);
  const limit = getTransactionSizeLimit(draft);
  if (size > limit) throw new TransactionTooLargeError(size, limit);

  let measured;
  try {
    measured = await context.estimateResourceLimits(message);
  } catch (error) {
    throw new TransactionSimulationError(error);
  }
  const budgeted = setTransactionMessageConfig(
    {
      computeUnitLimit: computeUnitBudget(measured.computeUnitLimit),
      loadedAccountsDataSizeLimit: loadedDataBudget(
        measured.loadedAccountsDataSizeLimit
      ),
    },
    message
  );
  return getBase64EncodedWireTransaction(compileTransaction(budgeted));
}

/**
 * The owner's first pull key: the wallet signs, Bench's approval of the key
 * comes first, and the new passkey's proof sits directly before.
 */
export function buildRegisterPullKeyTransaction(
  context: PullKeyTransactionContext,
  input: {
    key: Uint8Array;
    proof: SignedPasskeyApproval;
    benchApproval: BenchKeyApproval;
  }
): Promise<Base64EncodedWireTransaction> {
  return build(
    context,
    ({ payer }) =>
      getRegisterPullKeyInstructionAsync({
        payer,
        owner: createNoopSigner(context.owner),
        key: input.key,
        proof: input.proof.approval,
      }),
    [input.proof],
    input.benchApproval
  );
}

/** Another key: a registered key's approval (two before), then the new key's proof (directly before). */
export function buildAddPullKeyTransaction(
  context: PullKeyTransactionContext,
  input: {
    newKey: Uint8Array;
    approval: SignedPasskeyApproval;
    proof: SignedPasskeyApproval;
  }
): Promise<Base64EncodedWireTransaction> {
  return build(
    context,
    () =>
      getAddPullKeyInstructionAsync({
        owner: createNoopSigner(context.owner),
        newKey: input.newKey,
        approval: input.approval.approval,
        proof: input.proof.approval,
      }),
    [input.approval, input.proof]
  );
}

/** Removes a key, approved by any registered key (the removed one included). */
export function buildRemovePullKeyTransaction(
  context: PullKeyTransactionContext,
  input: { key: Uint8Array; approval: SignedPasskeyApproval }
): Promise<Base64EncodedWireTransaction> {
  return build(
    context,
    () =>
      getRemovePullKeyInstructionAsync({
        owner: createNoopSigner(context.owner),
        key: input.key,
        approval: input.approval.approval,
      }),
    [input.approval]
  );
}

/**
 * Every passkey lost: the wallet, with Bench's approval of the replacement
 * (first) and its proof (directly before), sets a replacement, which takes
 * effect after 7 days.
 */
export function buildStartPullKeyRecoveryTransaction(
  context: PullKeyTransactionContext,
  input: {
    newKey: Uint8Array;
    proof: SignedPasskeyApproval;
    benchApproval: BenchKeyApproval;
  }
): Promise<Base64EncodedWireTransaction> {
  return build(
    context,
    () =>
      getStartPullKeyRecoveryInstructionAsync({
        owner: createNoopSigner(context.owner),
        newKey: input.newKey,
        proof: input.proof.approval,
      }),
    [input.proof],
    input.benchApproval
  );
}

/** Stops a pending recovery with any registered key's approval; the wallet doesn't sign. */
export function buildCancelPullKeyRecoveryTransaction(
  context: PullKeyTransactionContext,
  input: { approval: SignedPasskeyApproval }
): Promise<Base64EncodedWireTransaction> {
  return build(context, async () => {
    const [pullKeys] = await findPullKeysPda({ owner: context.owner });
    return getCancelPullKeyRecoveryInstructionAsync({
      pullKeys,
      approval: input.approval.approval,
    });
  }, [input.approval]);
}
