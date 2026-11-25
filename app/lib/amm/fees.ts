/**
 * The owner's fee claim of a Bench token: its instruction and the budget
 * its transaction states. Bench prepares the claim with it
 * (app/lib/server/claim-fees-relay.ts), the owner's browser builds it again
 * to check what Bench prepared (app/lib/claim-fees/client.ts), and the
 * relay builds it once more before Bench's payer signs, each with the venue
 * it read from the chain itself.
 *
 *   dlmm_claim_fees  150,000 compute units (app/lib/dlmm/claim.ts)
 *
 * No server-only code: it runs in the owner's browser.
 */
import type { Address, Transaction } from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  DLMM_CLAIM_FEES_DISCRIMINATOR,
} from "../../generated/bench";
import {
  compileClaimFeesTransaction,
  type ClaimFeesPlan,
  type ClaimFeesTransactionInput,
} from "../claim-fees/transactions";
import {
  buildDlmmClaimFeesInstruction,
  DLMM_CLAIM_FEES_COMPUTE_UNIT_LIMIT,
  DLMM_FEES_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
} from "../dlmm/claim";
import type { PullVenue } from "./pull";

/** The claim's discriminator: a message that carries it is a claim. */
export const CLAIM_FEES_DISCRIMINATORS = [
  DLMM_CLAIM_FEES_DISCRIMINATOR,
] as const;

/** The claim's instruction for the token at `at`, with its budget. */
export async function claimFeesPlanFor(
  at: PullVenue,
  input: { payer: Address; owner: Address },
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<ClaimFeesPlan> {
  if (at.dlmm.pool !== at.venue.pool)
    throw new Error("A claim on DLMM Pro needs the pool's own accounts");
  return {
    instruction: await buildDlmmClaimFeesInstruction(
      { ...input, mint: at.venue.mint, accounts: at.dlmm },
      programAddress
    ),
    computeUnitLimit: DLMM_CLAIM_FEES_COMPUTE_UNIT_LIMIT,
    loadedAccountsDataSizeLimit: DLMM_FEES_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
  };
}

/**
 * The claim for the token at `at`, compiled and unsigned
 * (app/lib/claim-fees/transactions.ts: compileClaimFeesTransaction says the
 * shape).
 */
export async function buildClaimFeesTransactionFor(
  input: Omit<ClaimFeesTransactionInput, "mint" | "pool"> & PullVenue,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<Transaction> {
  return compileClaimFeesTransaction(
    input,
    await claimFeesPlanFor(
      input,
      { payer: input.benchPayer, owner: input.owner },
      programAddress
    )
  );
}
