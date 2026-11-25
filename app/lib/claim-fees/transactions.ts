/**
 * The owner's fee claim as a transaction (docs/creator-withdrawal-model.md,
 * Requirement 5; Who pays). Shape, as Bench's relay checks it
 * (app/lib/server/claim-fees-relay.ts):
 *
 * - a version 1 message, fee payer `bench_payer`, a recent blockhash
 * - both resource limits in the message config, as fixed numbers, and no
 *   priority fee
 * - `dlmm_claim_fees` (app/lib/amm/fees.ts), and nothing else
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

/** The claim's own instruction with the budget it states (app/lib/amm/fees.ts). */
export type ClaimFeesPlan = {
  instruction: Instruction;
  computeUnitLimit: number;
  loadedAccountsDataSizeLimit: number;
};

/**
 * The claim as a compiled version 1 transaction, without signatures,
 * shaped as the top of this file says, around `plan`: the claim's
 * instruction alone, `bench_payer` the fee payer, the blockhash in the
 * lifetime field, the plan's budget in the config. Prepare builds it; the
 * relay builds it again to compare. `getBase64EncodedWireTransaction` gives
 * the bytes that are signed and sent.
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
