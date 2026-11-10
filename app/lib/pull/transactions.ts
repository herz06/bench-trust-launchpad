/**
 * The pull's transaction, built in the owner's browser
 * (docs/creator-withdrawal-model.md, Pull without warning 3 and 4). Shape, as
 * Bench's relay checks it (app/lib/server/pull-relay.ts):
 *
 * - a version 1 message, fee payer `bench_payer`, a recent blockhash
 * - both resource limits in the message config, as fixed numbers
 * - the passkey check (secp256r1), then `withdraw_all` directly after it
 * - where pulls go through Jito: the tip, a transfer from `bench_payer` to
 *   one of Jito's tip accounts that names Jito's marker (jito.ts)
 * - signers: `bench_payer` and the owner's wallet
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

/** What a pull's transaction is built from. */
export type PullTransactionContext = {
  /** Bench's program, from the page's config; must be the program this client was generated for. */
  programId: Address;
  /** `bench_payer`: pays the fee and the tip, and lends the rent of the pull's wrapped-SOL account. */
  benchPayer: Address;
  /** The owner's wallet. */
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
 * tip if there is one. Throws `TransactionTooLargeError` if the approval's
 * client data doesn't fit; then the owner approves again.
 */
export async function buildPullTransaction(
  context: PullTransactionContext,
  approval: SignedPasskeyApproval
): Promise<Base64EncodedWireTransaction> {
  if (context.programId !== BENCH_PROGRAM_ADDRESS) {
    throw new Error(
      `The relay runs program ${context.programId}, but this client was generated for ${BENCH_PROGRAM_ADDRESS}`
    );
  }
  const payer = createNoopSigner(context.benchPayer);
  const withdrawAll = await buildWithdrawAllInstruction({
    payer: context.benchPayer,
    owner: context.owner,
    mint: context.mint,
    pool: context.pool,
    approval: approval.approval,
  });
  const instructions: Instruction[] = [
    // The program reads the instruction directly before its own.
    getSecp256r1Instruction(approval.signature),
    withdrawAll,
  ];
  if (context.tip)
    instructions.push(
      getTipInstruction({ payer: context.benchPayer, ...context.tip })
    );
  const message = pipe(
    createTransactionMessage({ version: 1 }),
    (m) => setTransactionMessageFeePayerSigner(payer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(context.lifetime, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
    (m) =>
      setTransactionMessageConfig(
        {
          computeUnitLimit: PULL_COMPUTE_UNIT_LIMIT,
          loadedAccountsDataSizeLimit: PULL_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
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
