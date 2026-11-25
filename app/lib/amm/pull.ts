/**
 * The pull of a Bench token: its instruction and the budget its
 * transaction states. The owner's browser builds the pull with it
 * (app/lib/pull/client.ts), and Bench's relay builds the same instruction
 * again to check the one it was sent, byte for byte
 * (app/lib/server/pull-relay.ts), with the venue the chain gives, never the
 * one a request names.
 *
 *   dlmm_withdraw_all  450,000 compute units (app/lib/dlmm/pull.ts)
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
  compilePullTransaction,
  type PullPlan,
  type PullTransactionContext,
} from "../pull/transactions";
import type { TokenVenue } from "./venue";

/**
 * Where a pull goes: the token's venue, and the pool's accounts as the
 * token's DLMM Pro record names them.
 */
export type PullVenue = {
  venue: TokenVenue;
  dlmm: DlmmPoolAccounts;
};

/** The pull's instruction for the token at `at`, with its budget. */
export async function pullPlanFor(
  at: PullVenue,
  input: {
    payer: Address;
    owner: Address;
    approval: PasskeyApprovalArgs;
  },
  programAddress?: Address
): Promise<PullPlan> {
  if (at.dlmm.pool !== at.venue.pool)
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

/**
 * The pull, unsigned, for the token at `at` (app/lib/pull/transactions.ts:
 * compilePullTransaction says the shape).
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
