import "server-only";
import type { Address } from "@solana/kit";
import { BENCH_PROGRAM_ADDRESS } from "../../generated/bench";
import { unclaimedFees } from "../claim-fees/claimable";
import { previewFees, type FeePreview } from "../claim-fees/preview";
import { decodeDammPool, decodeDammPosition } from "../damm-pool";
import { DAMM_V2_PROGRAM_ADDRESS } from "../launch-addresses";
import { findPullAccounts } from "../pull/accounts";
import type { AccountReader } from "./token-chain";

/**
 * What a fee claim or a collection would move for one live token, read from
 * the chain (docs/creator-withdrawal-model.md, Requirement 5 and Fees). The
 * owner's claim and Bench's collection in the settle job both decide from
 * this before anything is signed or paid for.
 */
export type FeeState = FeePreview & {
  /** The rent minimum of an account without data, which the numbers use. */
  rentMinimum: bigint;
};

/**
 * Reads the token's pool, the program's position in it, the token's SOL vault
 * and the program's fee account at "confirmed", and works out what
 * `claim_fees` and `collect_fees` would move right now.
 *
 * The four accounts come from one request, so they are one moment of the
 * chain. Read one by one, a position could be answered from a later slot
 * than its pool (two nodes behind one RPC URL): just after a claim, its
 * checkpoint would then be ahead of the pool's counter, and the fees would
 * come out as an absurd amount.
 *
 * `pool` is the one in the token's launch record. Throws if the pool or the
 * position isn't DAMM v2's, or the position belongs to another pool; its
 * errors name no address.
 */
export async function readFeeState(
  reader: Pick<AccountReader, "getAccounts" | "minimumBalance">,
  token: { owner: Address; mint: Address; pool: Address },
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<FeeState> {
  const accounts = await findPullAccounts(token, { programAddress });
  const [[pool, position, saleVault, benchFees], rentMinimum] =
    await Promise.all([
      reader.getAccounts([
        token.pool,
        accounts.position,
        accounts.saleVault,
        accounts.benchFees,
      ]),
      reader.minimumBalance(0),
    ]);
  if (!pool || pool.owner !== DAMM_V2_PROGRAM_ADDRESS)
    throw new Error("The token's pool isn't a DAMM v2 account");
  if (!position || position.owner !== DAMM_V2_PROGRAM_ADDRESS)
    throw new Error("The token's position isn't a DAMM v2 account");
  const decoded = decodeDammPosition(position.data);
  if (decoded.pool !== token.pool)
    throw new Error("The position belongs to another pool");
  return {
    ...previewFees({
      // What the position hasn't claimed, as DAMM v2 counts it.
      fees: unclaimedFees(decodeDammPool(pool.data), decoded).lamports,
      saleVaultLamports: saleVault?.lamports ?? 0n,
      benchFeesLamports: benchFees?.lamports ?? 0n,
      rentMinimum,
    }),
    rentMinimum,
  };
}
