/**
 * The owner's fee claim of a Bench token, on the AMM its pool is on: its
 * instruction and the budget its transaction states. Bench prepares the
 * claim with it (app/lib/server/claim-fees-relay.ts), the owner's browser
 * builds it again to check what Bench prepared (app/lib/claim-fees/client.ts),
 * and the relay builds it once more before Bench's payer signs, each with
 * the venue it read from the chain itself.
 *
 *   DAMM v2   claim_fees       120,000 compute units (app/lib/claim-fees/transactions.ts)
 *   DLMM Pro  dlmm_claim_fees  150,000 compute units (app/lib/dlmm/claim.ts)
 *
 * No server-only code: it runs in the owner's browser.
 */
import type { Address, Transaction } from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  CLAIM_FEES_DISCRIMINATOR,
  DLMM_CLAIM_FEES_DISCRIMINATOR,
} from "../../generated/bench";
import {
  buildClaimFeesInstruction,
  CLAIM_FEES_COMPUTE_UNIT_LIMIT,
  CLAIM_FEES_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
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

/** The two claims' discriminators: a message that carries either is a claim. */
export const CLAIM_FEES_DISCRIMINATORS = [
  CLAIM_FEES_DISCRIMINATOR,
  DLMM_CLAIM_FEES_DISCRIMINATOR,
] as const;

/** The claim's instruction for the token at `at`, with its AMM's budget. */
export async function claimFeesPlanFor(
  at: PullVenue,
  input: { payer: Address; owner: Address },
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<ClaimFeesPlan> {
  switch (at.venue.amm) {
    case "damm":
      return {
        instruction: await buildClaimFeesInstruction(
          { ...input, mint: at.venue.mint, pool: at.venue.pool },
          programAddress
        ),
        computeUnitLimit: CLAIM_FEES_COMPUTE_UNIT_LIMIT,
        loadedAccountsDataSizeLimit: CLAIM_FEES_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
      };
    case "dlmm":
      if (!at.dlmm || at.dlmm.pool !== at.venue.pool)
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
}

/**
 * The claim for the token at `at`, compiled and unsigned
 * (app/lib/claim-fees/transactions.ts: buildClaimFeesTransaction says the
 * shape; on DAMM v2 the bytes are exactly its).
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
