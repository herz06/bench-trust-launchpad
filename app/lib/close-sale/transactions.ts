/**
 * The owner's close of their trusted sale as a transaction
 * (docs/creator-withdrawal-model.md, Closing the trusted sale and Launch
 * reliability). Its shape:
 *
 * - a version 1 message, fee payer `bench_payer`, a durable nonce where a
 *   blockhash would stand
 * - both resource limits in the message config, and no priority fee
 * - `[AdvanceNonceAccount, close_sale]`: bench_payer the nonce's authority,
 *   and `close_sale` for the owner's wallet, whose token state and pull keys
 *   follow from it
 * - signers: `bench_payer` and the owner's wallet
 *
 * Bench's server builds it (prepare), the owner's browser builds it again
 * from the owner's own wallet before signing (`checkPreparedClose` in
 * ./client.ts), and Bench's relay builds it again before it adds its
 * signature (app/lib/server/close-sale-relay.ts). Each takes only a message
 * that is the same byte for byte. So nothing here varies but Bench's payer,
 * the owner, the nonce account and its value.
 *
 * The signers are no-op signers: every signature stays empty here. Nothing
 * here reads the chain, and there is no server-only code.
 */
import {
  appendTransactionMessageInstruction,
  compileTransaction,
  createNoopSigner,
  createTransactionMessage,
  pipe,
  setTransactionMessageConfig,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingDurableNonce,
  type Address,
  type Nonce,
  type Transaction,
  type V1TransactionConfig,
} from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  getCloseSaleInstructionAsync,
} from "../../generated/bench";

/**
 * The close's budget, stated in its v1 message config (on v1 an unset limit
 * means zero). `close_sale` used 9,006 compute units in the program's tests
 * (LiteSVM, 2026-11-09) and AdvanceNonceAccount adds the System Program's
 * 150; the limit leaves about three times that. Loaded account data is
 * Bench's program (about 0.65 MB after step 5) and a few small accounts.
 */
export const CLOSE_SALE_COMPUTE_UNIT_LIMIT = 30_000;
export const CLOSE_SALE_LOADED_ACCOUNTS_DATA_SIZE_LIMIT = 2 * 1024 * 1024;

/** The budget every close Bench prepares states. */
export const CLOSE_SALE_BUDGET: V1TransactionConfig = Object.freeze({
  computeUnitLimit: CLOSE_SALE_COMPUTE_UNIT_LIMIT,
  loadedAccountsDataSizeLimit: CLOSE_SALE_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
});

/** What a close's transaction is built from. */
export type CloseSaleTransactionInput = {
  /** `bench_payer`: pays the fee, and is the nonce's authority. */
  benchPayer: Address;
  /** The owner's wallet: the other signer, whose sale closes. */
  owner: Address;
  /** One of Bench's nonce accounts, and the value it holds. */
  nonceAccount: Address;
  nonce: Nonce;
  config: V1TransactionConfig;
  programAddress?: Address;
};

/**
 * The close as a compiled version 1 transaction, without signatures:
 * `[AdvanceNonceAccount, close_sale]`, bench_payer the fee payer and the
 * nonce's authority, `nonce` in the lifetime field, the budget in the config.
 */
export async function buildCloseSaleTransaction(
  input: CloseSaleTransactionInput
): Promise<Transaction> {
  const close = await getCloseSaleInstructionAsync(
    { owner: createNoopSigner(input.owner) },
    { programAddress: input.programAddress ?? BENCH_PROGRAM_ADDRESS }
  );
  const message = pipe(
    createTransactionMessage({ version: 1 }),
    (m) =>
      setTransactionMessageFeePayerSigner(
        createNoopSigner(input.benchPayer),
        m
      ),
    (m) => appendTransactionMessageInstruction(close, m),
    // Puts AdvanceNonceAccount first and the nonce where a blockhash would go.
    (m) =>
      setTransactionMessageLifetimeUsingDurableNonce(
        {
          nonce: input.nonce,
          nonceAccountAddress: input.nonceAccount,
          nonceAuthorityAddress: input.benchPayer,
        },
        m
      ),
    (m) => setTransactionMessageConfig(input.config, m)
  );
  return compileTransaction(message);
}
