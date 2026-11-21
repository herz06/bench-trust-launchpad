/**
 * The pull of a Bench token, on the AMM its pool is on: its instruction and
 * the budget its transaction states. The owner's browser builds the pull
 * with it (app/lib/pull/client.ts), and Bench's relay builds the same
 * instruction again to check the one it was sent, byte for byte
 * (app/lib/server/pull-relay.ts), with the venue the chain gives, never the
 * one a request names.
 *
 *   DAMM v2   withdraw_all       300,000 compute units (app/lib/pull/transactions.ts)
 *   DLMM Pro  dlmm_withdraw_all  450,000 compute units (app/lib/dlmm/pull.ts)
 *
 * No server-only code: it runs in the owner's browser.
 */
import type { Address, Base64EncodedWireTransaction } from "@solana/kit";
import type { PasskeyApprovalArgs } from "../../generated/bench";
import type { DlmmPoolAccounts } from "../dlmm/bench-addresses";
import {
  buildDlmmWithdrawAllInstruction,
  DLMM_PULL_COMPUTE_UNIT_LIMIT,
  DLMM_PULL_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
} from "../dlmm/pull";
import type { SignedPasskeyApproval } from "../pull-keys/encoding";
import {
  buildWithdrawAllInstruction,
  compilePullTransaction,
  PULL_COMPUTE_UNIT_LIMIT,
  PULL_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
  type PullPlan,
  type PullTransactionContext,
} from "../pull/transactions";
import type { TokenVenue } from "./venue";

/**
 * Where a pull goes: the token's venue, and on DLMM Pro the pool's accounts
 * as the token's DLMM Pro record names them (null on DAMM v2, whose
 * accounts follow from the mint and the pool).
 */
export type PullVenue = {
  venue: TokenVenue;
  dlmm: DlmmPoolAccounts | null;
};

/** The pull's instruction for the token at `at`, with its AMM's budget. */
export async function pullPlanFor(
  at: PullVenue,
  input: {
    payer: Address;
    owner: Address;
    approval: PasskeyApprovalArgs;
  },
  programAddress?: Address
): Promise<PullPlan> {
  switch (at.venue.amm) {
    case "damm":
      return {
        instruction: await buildWithdrawAllInstruction(
          { ...input, mint: at.venue.mint, pool: at.venue.pool },
          programAddress
        ),
        computeUnitLimit: PULL_COMPUTE_UNIT_LIMIT,
        loadedAccountsDataSizeLimit: PULL_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
      };
    case "dlmm":
      if (!at.dlmm || at.dlmm.pool !== at.venue.pool)
        throw new Error("A pull on DLMM Pro needs the pool's own accounts");
      return {
        instruction: await buildDlmmWithdrawAllInstruction(
          { ...input, mint: at.venue.mint, accounts: at.dlmm },
          programAddress
        ),
        computeUnitLimit: DLMM_PULL_COMPUTE_UNIT_LIMIT,
        loadedAccountsDataSizeLimit: DLMM_PULL_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
      };
  }
}

/**
 * The pull, unsigned, for the token at `at` (app/lib/pull/transactions.ts:
 * buildPullTransaction says the shape; on DAMM v2 the bytes are exactly
 * its).
 */
export async function buildPullTransactionFor(
  context: Omit<PullTransactionContext, "mint" | "pool"> & PullVenue,
  approval: SignedPasskeyApproval
): Promise<Base64EncodedWireTransaction> {
  return compilePullTransaction(
    context,
    approval,
    await pullPlanFor(
      context,
      {
        payer: context.benchPayer,
        owner: context.owner,
        approval: approval.approval,
      },
      context.programId
    )
  );
}
