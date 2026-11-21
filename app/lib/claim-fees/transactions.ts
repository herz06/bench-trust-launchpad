/**
 * The owner's fee claim as a transaction (docs/creator-withdrawal-model.md,
 * Requirement 5; Who pays). Shape, as Bench's relay checks it
 * (app/lib/server/claim-fees-relay.ts):
 *
 * - a version 1 message, fee payer `bench_payer`, a recent blockhash
 * - both resource limits in the message config, as fixed numbers, and no
 *   priority fee
 * - `claim_fees`, and nothing else
 * - signers: `bench_payer` and the owner's wallet
 *
 * Bench's server builds it (prepare), the owner's wallet signs it in their
 * browser (Turnkey; a claim needs no passkey), and Bench's relay builds it
 * again and takes only a message that is the same byte for byte. So nothing
 * here varies but the owner, their token, its pool and the blockhash.
 *
 * The signers are no-op signers: every signature stays empty here.
 *
 * Nothing here reads the chain or asks anyone, and there is no server-only
 * code: a browser builds the same claim from what a token's page has loaded.
 * The program doesn't ask who pays, so `buildClaimFeesInstruction` with the
 * owner as `payer` is the claim an owner sends without Bench.
 */
import {
  appendTransactionMessageInstruction,
  compileTransaction,
  createNoopSigner,
  createTransactionMessage,
  pipe,
  setTransactionMessageConfig,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Blockhash,
  type Instruction,
  type Transaction,
} from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  getClaimFeesInstruction,
} from "../../generated/bench";
import { findPullAccounts } from "../pull/accounts";

/**
 * The claim's budget, stated in its version 1 message config (on v1 an unset
 * limit means zero). Measured in the program's tests against mainnet's
 * DAMM v2 build (LiteSVM, 2026-11-10): 57,800 to 59,300 compute units, 10 of
 * the 64 entries of the instruction trace, and 882 bytes as a version 1
 * transaction. The limit leaves about twice that: the search for the
 * wrapped-SOL account's bump varies from token to token.
 */
export const CLAIM_FEES_COMPUTE_UNIT_LIMIT = 120_000;
/**
 * The claim loads DAMM v2 (2.2 MB of program data on mainnet), Bench's
 * program and the SPL Token program, like the pull: the same limit.
 */
export const CLAIM_FEES_LOADED_ACCOUNTS_DATA_SIZE_LIMIT = 8 * 1024 * 1024;

/** What a claim's transaction is built from. */
export type ClaimFeesTransactionInput = {
  /** `bench_payer`: pays the fee, and lends the rent of the claim's wrapped-SOL account. */
  benchPayer: Address;
  /** The owner's wallet: the other signer, and where the SOL goes. */
  owner: Address;
  /** The owner's token. */
  mint: Address;
  /** The token's pool, from its launch record. */
  pool: Address;
  lifetime: { blockhash: Blockhash; lastValidBlockHeight: bigint };
};

/**
 * `claim_fees` for `owner`'s token, paid by `payer`. Every account follows
 * from the owner, the mint and the pool: they are the pull's
 * (../pull/accounts.ts) without the settings and the pull keys. The pool is
 * read-only: a fee claim doesn't write it.
 */
export async function buildClaimFeesInstruction(
  input: { payer: Address; owner: Address; mint: Address; pool: Address },
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<Instruction> {
  const a = await findPullAccounts(input, { programAddress });
  return getClaimFeesInstruction(
    {
      payer: createNoopSigner(input.payer),
      owner: createNoopSigner(input.owner),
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
    },
    { programAddress }
  );
}

/**
 * The claim as a compiled version 1 transaction, without signatures:
 * `claim_fees` alone, `bench_payer` the fee payer, the blockhash in the
 * lifetime field, the budget in the config. Prepare builds it; the relay
 * builds it again to compare. `getBase64EncodedWireTransaction` gives the
 * bytes that are signed and sent.
 */
export async function buildClaimFeesTransaction(
  input: ClaimFeesTransactionInput,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<Transaction> {
  return compileClaimFeesTransaction(input, {
    instruction: await buildClaimFeesInstruction(
      {
        payer: input.benchPayer,
        owner: input.owner,
        mint: input.mint,
        pool: input.pool,
      },
      programAddress
    ),
    computeUnitLimit: CLAIM_FEES_COMPUTE_UNIT_LIMIT,
    loadedAccountsDataSizeLimit: CLAIM_FEES_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
  });
}

/** A claim's own instruction with the budget its AMM's claim states. */
export type ClaimFeesPlan = {
  instruction: Instruction;
  computeUnitLimit: number;
  loadedAccountsDataSizeLimit: number;
};

/**
 * The claim as `buildClaimFeesTransaction` shapes it (see there), around
 * `plan`: the claim's instruction alone, `bench_payer` the fee payer, the
 * plan's budget. Shared by the claims of both AMMs (app/lib/amm/fees.ts).
 */
export function compileClaimFeesTransaction(
  input: Pick<ClaimFeesTransactionInput, "benchPayer" | "lifetime">,
  plan: ClaimFeesPlan
): Transaction {
  const message = pipe(
    createTransactionMessage({ version: 1 }),
    (m) =>
      setTransactionMessageFeePayerSigner(
        createNoopSigner(input.benchPayer),
        m
      ),
    (m) => setTransactionMessageLifetimeUsingBlockhash(input.lifetime, m),
    (m) => appendTransactionMessageInstruction(plan.instruction, m),
    (m) =>
      setTransactionMessageConfig(
        {
          computeUnitLimit: plan.computeUnitLimit,
          loadedAccountsDataSizeLimit: plan.loadedAccountsDataSizeLimit,
        },
        m
      )
  );
  return compileTransaction(message);
}
