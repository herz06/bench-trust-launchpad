/**
 * What the program's position in a Bench token's DLMM Pro pool has earned
 * and not claimed, in lamports, read the way a claim would pay it: the
 * owner's page shows it, Bench's claim relay checks a claim against it, and
 * Bench's upkeep decides from it whether a collection is worth sending. The
 * DAMM v2 side is ../claim-fees/claimable.ts.
 *
 * Read from four accounts, in one request by the caller
 * (`dlmmFeeAccountsOf`): the pool, its two tick arrays and the position.
 * - A pool that reads as Bench's (pool.ts), whatever Meteora's operators
 *   switched off in it (its status): the position's fees of its range
 *   (claimable.ts: claimableFees).
 * - A pool a pull emptied (holders own all but a few base units, so the
 *   position holds nothing): no range earns any more, and what a claim
 *   pays is what each slot counted before, `feePendingY`. A claim still
 *   pays that, and what waits in the token's SOL vault with it.
 * - A pool DLMM Pro opened (pool.ts: dlmmPoolOpened): the program claims
 *   none of its fees any more, for good. The owner's claim pays only what
 *   waits in the token's SOL vault, and Bench's collection is refused. Said
 *   as such: no fees are read.
 * - Anything else: null, nothing is read into it.
 *
 * Pure: no server-only code, no chain access.
 */
import type { Address } from "@solana/kit";
import {
  decodeDlmmPool,
  decodeDlmmPositionArray,
  type DlmmPositionArray,
} from "./accounts";
import type { DlmmPoolAccounts } from "./bench-addresses";
import { claimableFees } from "./claimable";
import { benchPoolOf, dlmmPoolOpened, slotLiquidity } from "./pool";
import { DLMM_PRO_PROGRAM_ADDRESS, type DlmmAccount } from "./program";
import { WSOL_MINT_ADDRESS } from "../launch-addresses";

/** The four accounts the fees are read from, in this order: pool, floor's tick array, top's tick array, position. */
export function dlmmFeeAccountsOf(
  accounts: Pick<
    DlmmPoolAccounts,
    "pool" | "tickArrayLower" | "tickArrayUpper" | "position"
  >
): readonly [Address, Address, Address, Address] {
  return [
    accounts.pool,
    accounts.tickArrayLower,
    accounts.tickArrayUpper,
    accounts.position,
  ];
}

export type DlmmFeeRead =
  /** DLMM Pro opened the pool: the program claims none of its fees any more. */
  | { opened: true }
  /** What a claim of everything would take out of the pool, in lamports. */
  | { opened: false; lamports: bigint };

const owned = (account: DlmmAccount | null) =>
  account && account.owner === DLMM_PRO_PROGRAM_ADDRESS ? account : null;

/**
 * The fees of the program's position in the pool at `address` of `mint`,
 * from the four accounts `dlmmFeeAccountsOf` names (see above). Null for
 * accounts that aren't that pool and its position.
 */
export function dlmmFeesOf(input: {
  address: Address;
  mint: Address;
  pool: DlmmAccount | null;
  floorTickArray: DlmmAccount | null;
  topTickArray: DlmmAccount | null;
  position: DlmmAccount | null;
}): DlmmFeeRead | null {
  const poolAccount = owned(input.pool);
  const positionAccount = owned(input.position);
  if (!poolAccount || !positionAccount) return null;
  let header;
  let position: DlmmPositionArray;
  try {
    header = decodeDlmmPool(poolAccount.data);
    position = decodeDlmmPositionArray(positionAccount.data);
  } catch {
    return null;
  }
  if (
    header.tokenXMint !== input.mint ||
    header.tokenYMint !== WSOL_MINT_ADDRESS ||
    position.pool !== input.address
  )
    return null;
  if (dlmmPoolOpened(header)) return { opened: true };

  // A paused pool's fee counters are those of an open one: its status
  // switches off swaps and adding, not what has been earned.
  const pool = benchPoolOf(
    {
      address: input.address,
      mint: input.mint,
      pool: input.pool,
      floorTickArray: input.floorTickArray,
      topTickArray: input.topTickArray,
      position: input.position,
    },
    { anyStatus: true }
  );
  if (pool) {
    try {
      return {
        opened: false,
        lamports: claimableFees(pool, position).lamports,
      };
    } catch {
      return null;
    }
  }
  // Emptied by a pull: nothing in any slot, only what each counted before.
  if (position.slots.some((slot) => slotLiquidity(slot) !== 0n)) return null;
  const lamports = position.slots.reduce(
    (sum, slot) => sum + slot.feePendingY,
    0n
  );
  return { opened: false, lamports };
}
