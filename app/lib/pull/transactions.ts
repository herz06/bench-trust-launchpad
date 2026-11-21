/**
 * The pull's transaction, built in the owner's browser
 * (docs/creator-withdrawal-model.md, Pull without warning 3 and 4). Shape, as
 * Bench's relay checks it (app/lib/server/pull-relay.ts):
 *
 * - a version 1 message, fee payer the owner's wallet, a recent blockhash
 *   (the owner pays their pull's fee and tip, decided 2026-11-13)
 * - both resource limits in the message config, as fixed numbers, and no
 *   priority fee
 * - the passkey check (secp256r1), then `withdraw_all` directly after it,
 *   with `bench_payer` as its payer: it lends the rent of the pull's
 *   wrapped-SOL account, which the program pays back before the instruction
 *   ends, so it signs but pays nothing
 * - where pulls go through Jito: the tip, a transfer from the owner's wallet
 *   to one of Jito's tip accounts that names Jito's marker (jito.ts), after
 *   `withdraw_all`, so that what the pull pays can cover it
 * - signers: the owner's wallet, first as the fee payer, and `bench_payer`
 *
 * Nothing here asks anyone anything. Every other Bench transaction is
 * simulated to measure its budget; this one isn't, because a simulation is a
 * request to an RPC, and nothing may show a pull before it has landed. Its
 * budget is a constant instead, and Bench's relay simulates it on its own
 * RPC just before it submits it. The blockhash, the owner's pull-keys counter
 * and the token's pool are what the token page loads anyway.
 *
 * The signers are no-op signers: every signature stays empty here. The
 * owner's wallet signs next (Turnkey), then the relay adds `bench_payer`'s.
 */
import {
  appendTransactionMessageInstructions,
  compileTransaction,
  createNoopSigner,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getTransactionSize,
  getTransactionSizeLimit,
  pipe,
  setTransactionMessageConfig,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Base64EncodedWireTransaction,
  type Blockhash,
  type Instruction,
} from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  getWithdrawAllInstructionAsync,
  type PasskeyApprovalArgs,
} from "../../generated/bench";
import {
  getSecp256r1Instruction,
  type SignedPasskeyApproval,
} from "../pull-keys/encoding";
import { TransactionTooLargeError } from "../pull-keys/transactions";
import { findPullAccounts } from "./accounts";
import { getTipInstruction, type PullTip } from "./jito";

/**
 * The pull's budget, stated in its version 1 message config (on v1 an unset
 * limit means zero). Measured in the program's tests against mainnet's
 * DAMM v2 build (LiteSVM, 2026-11-10): 158,000 to 161,000 compute units for
 * launches from 0.001 SOL to 10,000 SOL, 125,000 into outside liquidity. The
 * limit leaves room for the searches for two program addresses' bumps, which
 * vary from token to token.
 */
export const PULL_COMPUTE_UNIT_LIMIT = 300_000;
/**
 * The pull loads DAMM v2 (2.2 MB of program data on mainnet), Bench's
 * program and the SPL Token program: the same limit as the launch.
 */
export const PULL_LOADED_ACCOUNTS_DATA_SIZE_LIMIT = 8 * 1024 * 1024;

/** Solana's base fee for each signature, those the precompiles verify included. */
export const LAMPORTS_PER_SIGNATURE = 5_000n;
/**
 * The pull's network fee: three signatures, the owner's wallet's, Bench's
 * payer's and the one the passkey check verifies, and no priority fee (the
 * relay takes none). The owner's wallet pays it, as the fee payer.
 */
export const PULL_FEE_LAMPORTS = 3n * LAMPORTS_PER_SIGNATURE;

/**
 * The least the owner's wallet must hold to pull: the rent minimum of a
 * wallet (`walletMinimum`, the cluster's), the fee and, where pulls go
 * through Jito, the tip. With that much the pull lands whatever it pays,
 * nothing included: a fee payer that holds its minimum may not end below
 * it, and the fee and the tip leave it at its minimum at least. The page
 * asks for it before the passkey is.
 */
export function pullWalletNeeds(cost: {
  walletMinimum: bigint;
  tipLamports: bigint;
}): bigint {
  return cost.walletMinimum + PULL_FEE_LAMPORTS + cost.tipLamports;
}

/** What a pull's transaction is built from. */
export type PullTransactionContext = {
  /** Bench's program, from the page's config; must be the program this client was generated for. */
  programId: Address;
  /**
   * `bench_payer`: `withdraw_all`'s payer only. It lends the rent of the
   * pull's wrapped-SOL account, which comes back before the instruction
   * ends, so it signs and pays nothing.
   */
  benchPayer: Address;
  /** The owner's wallet: the fee payer, and the tip's source. */
  owner: Address;
  /** The owner's token. */
  mint: Address;
  /** The token's pool, from its launch record. */
  pool: Address;
  lifetime: { blockhash: Blockhash; lastValidBlockHeight: bigint };
  /** Jito's tip where pulls go through Jito; null elsewhere (localnet, devnet). */
  tip: PullTip | null;
};

/**
 * `withdraw_all` for `owner`'s token, paid by `payer`. Every account follows
 * from the owner, the mint and the pool (accounts.ts). The relay builds the
 * same instruction to check a pull against.
 */
export async function buildWithdrawAllInstruction(
  input: {
    payer: Address;
    owner: Address;
    mint: Address;
    pool: Address;
    approval: PasskeyApprovalArgs;
  },
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<Instruction> {
  const a = await findPullAccounts(input, { programAddress });
  return await getWithdrawAllInstructionAsync(
    {
      payer: createNoopSigner(input.payer),
      owner: createNoopSigner(input.owner),
      global: a.global,
      pullKeys: a.pullKeys,
      tokenState: a.tokenState,
      launchRecord: a.launchRecord,
      mint: input.mint,
      tokenVault: a.tokenVault,
      saleVault: a.saleVault,
      pullWsol: a.pullWsol,
      benchFees: a.benchFees,
      poolAuthority: a.poolAuthority,
      pool: input.pool,
      position: a.position,
      positionNftAccount: a.positionNftAccount,
      dammTokenAVault: a.dammTokenAVault,
      dammTokenBVault: a.dammTokenBVault,
      dammEventAuthority: a.dammEventAuthority,
      approval: input.approval,
    },
    { programAddress }
  );
}

/**
 * The pull, unsigned: the passkey's approval of it (a signature over
 * `pullChallenge` at the owner's current counter), `withdraw_all`, and the
 * tip if there is one, all paid by the owner's wallet. Throws
 * `TransactionTooLargeError` if the approval's client data doesn't fit;
 * then the owner approves again.
 */
export async function buildPullTransaction(
  context: PullTransactionContext,
  approval: SignedPasskeyApproval
): Promise<Base64EncodedWireTransaction> {
  return compilePullTransaction(context, approval, {
    instruction: await buildWithdrawAllInstruction({
      payer: context.benchPayer,
      owner: context.owner,
      mint: context.mint,
      pool: context.pool,
      approval: approval.approval,
    }),
    computeUnitLimit: PULL_COMPUTE_UNIT_LIMIT,
    loadedAccountsDataSizeLimit: PULL_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
  });
}

/** A pull's own instruction with the budget its AMM's pull states. */
export type PullPlan = {
  instruction: Instruction;
  computeUnitLimit: number;
  loadedAccountsDataSizeLimit: number;
};

/**
 * The pull as `buildPullTransaction` shapes it (see there), around `plan`:
 * the passkey check, the pull's instruction, the tip if there is one, in a
 * version 1 message paid by the owner with the plan's budget. Shared by the
 * pulls of both AMMs (app/lib/amm/pull.ts).
 */
export function compilePullTransaction(
  context: Pick<
    PullTransactionContext,
    "programId" | "owner" | "lifetime" | "tip"
  >,
  approval: SignedPasskeyApproval,
  plan: PullPlan
): Base64EncodedWireTransaction {
  if (context.programId !== BENCH_PROGRAM_ADDRESS) {
    throw new Error(
      `The relay runs program ${context.programId}, but this client was generated for ${BENCH_PROGRAM_ADDRESS}`
    );
  }
  const feePayer = createNoopSigner(context.owner);
  const instructions: Instruction[] = [
    // The program reads the instruction directly before its own.
    getSecp256r1Instruction(approval.signature),
    plan.instruction,
  ];
  // After the pull, which pays the owner first.
  if (context.tip)
    instructions.push(
      getTipInstruction({ payer: context.owner, ...context.tip })
    );
  const message = pipe(
    createTransactionMessage({ version: 1 }),
    (m) => setTransactionMessageFeePayerSigner(feePayer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(context.lifetime, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
    (m) =>
      setTransactionMessageConfig(
        {
          computeUnitLimit: plan.computeUnitLimit,
          loadedAccountsDataSizeLimit: plan.loadedAccountsDataSizeLimit,
        },
        m
      )
  );
  const transaction = compileTransaction(message);
  const size = getTransactionSize(transaction);
  const limit = getTransactionSizeLimit(transaction);
  if (size > limit) throw new TransactionTooLargeError(size, limit);
  return getBase64EncodedWireTransaction(transaction);
}
