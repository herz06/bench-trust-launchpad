/**
 * The owner's close of their trusted sale as a transaction
 * (docs/creator-withdrawal-model.md, Closing the trusted sale and Launch
 * reliability). Its shape:
 *
 * - a version 1 message, fee payer `bench_payer`, a recent blockhash
 * - both resource limits in the message config, and the close's fixed
 *   priority fee, which Bench pays (`CLOSE_SALE_PRIORITY_FEE_LAMPORTS`)
 * - `close_sale` for the owner's wallet, whose token state and pull keys
 *   follow from it, and nothing else
 * - signers: `bench_payer` and the owner's wallet
 *
 * Bench's server builds it (prepare), the owner's browser builds it again
 * from the owner's own wallet before signing (`checkPreparedClose` in
 * ./client.ts), and Bench's relay builds it again before it adds its
 * signature (app/lib/server/close-sale-relay.ts). Each takes only a message
 * that is the same byte for byte. So nothing here varies but Bench's payer,
 * the owner and the blockhash.
 *
 * Until 2026-11-15 the close ran on one of Bench's durable nonce accounts.
 * On a recent blockhash a signed close can land only until that blockhash
 * runs out, about a minute after it was prepared: none can be kept and
 * landed later.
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
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Blockhash,
  type Transaction,
  type V1TransactionConfig,
} from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  getCloseSaleInstructionAsync,
} from "../../generated/bench";
import { BENCH_LOADED_DATA_LIMIT } from "../chain/loaded-data";

/**
 * The close's budget, stated in its v1 message config (on v1 an unset limit
 * means zero). `close_sale` used 10,387 compute units in the program's tests
 * (LiteSVM, 2026-11-27, with the check that refuses a durable nonce; 9,006
 * before); the limit leaves about three times that. Loaded account data is
 * Bench's program and a few small accounts (../chain/loaded-data.ts).
 */
export const CLOSE_SALE_COMPUTE_UNIT_LIMIT = 30_000;
export const CLOSE_SALE_LOADED_ACCOUNTS_DATA_SIZE_LIMIT =
  BENCH_LOADED_DATA_LIMIT;

/**
 * The close's priority fee: a total in lamports (a v1 message states the
 * fee whole, not per compute unit), fixed, and paid by Bench with the rest
 * of the close's fee (decided 2026-11-30; docs/creator-withdrawal-model.md,
 * Launch reliability, item 1). A close is the owner's one press and can
 * land only while its blockhash lasts, so it shouldn't wait behind busier
 * transactions. One amount on every close, never a rising one: the close
 * stays one exact message, which prepare, the owner's browser and the relay
 * each build and compare byte for byte. Over the close's 30,000 compute
 * units it is about 3.3 lamports a unit, some forty times what mainnet's
 * "high" level asked on the day it was set.
 */
export const CLOSE_SALE_PRIORITY_FEE_LAMPORTS = 100_000n;

/** The budget every close Bench prepares states. */
export const CLOSE_SALE_BUDGET: V1TransactionConfig = Object.freeze({
  computeUnitLimit: CLOSE_SALE_COMPUTE_UNIT_LIMIT,
  loadedAccountsDataSizeLimit: CLOSE_SALE_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
  priorityFeeLamports: CLOSE_SALE_PRIORITY_FEE_LAMPORTS,
});

/** What a close's transaction is built from. */
export type CloseSaleTransactionInput = {
  /** `bench_payer`: pays the fee. */
  benchPayer: Address;
  /** The owner's wallet: the other signer, whose sale closes. */
  owner: Address;
  /**
   * A recent blockhash. `lastValidBlockHeight` isn't part of the message: it
   * only tells a client when to give up, so a check that builds the close
   * again may pass anything there.
   */
  lifetime: { blockhash: Blockhash; lastValidBlockHeight: bigint };
  config: V1TransactionConfig;
  programAddress?: Address;
};

/**
 * The close as a compiled version 1 transaction, without signatures:
 * `close_sale` alone, bench_payer the fee payer, the blockhash in the
 * lifetime field, the budget in the config.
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
    (m) => setTransactionMessageLifetimeUsingBlockhash(input.lifetime, m),
    (m) => appendTransactionMessageInstruction(close, m),
    (m) => setTransactionMessageConfig(input.config, m)
  );
  return compileTransaction(message);
}
