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
 * - A pool DLMM Pro opened (pool.ts: dlmmPoolOpened), and otherwise the one
 *   Bench created, as the program holds it to before it pays out of it: the
 *   program claims none of its fees any more, for good. The owner's claim
 *   pays only what waits in the token's SOL vault, and Bench's collection
 *   is refused. Said as such: no fees are read. An opened pool changed in
 *   any other way is refused by the program outright, so it reads as
 *   anything else here.
 * - Anything else: null, nothing is read into it.
 *
 * Pure: no server-only code, no chain access.
 */
import type { Address } from "@solana/kit";
import {
  decodeDlmmPool,
  decodeDlmmPositionArray,
  DLMM_POOL_ACTIVATION_SIZE,
  DLMM_POOL_HEADER_SIZE,
  type DlmmPool,
  type DlmmPositionArray,
} from "./accounts";
import type { DlmmPoolAccounts } from "./bench-addresses";
import { claimableFees } from "./claimable";
import { benchPoolOf, dlmmPoolOpened, NOBODY, slotLiquidity } from "./pool";
import {
  ACTIVATION_MODE_BONDING_CURVE,
  ACTIVATION_MODE_OPEN,
  DLMM_PRO_PROGRAM_ADDRESS,
  EXTENSION_ACTIVATION_ACCESS,
  type DlmmAccount,
} from "./program";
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

/** What the program holds an opened pool to: the token state and the token's DLMM Pro record's two reserves. */
export type OpenedPoolBench = {
  tokenState: Address;
  reserveX: Address;
  reserveY: Address;
};

/**
 * Whether an opened pool is otherwise the one Bench created, as the program
 * checks before the owner's claim pays what waits out of it (fees.rs:
 * `WhenOpened`; layout.rs: `is_opened_from`): exactly a pool with the access
 * extension alone, the record's reserves, and Bench's access rule (the token
 * state the only address for adding and removing, nobody named for swaps,
 * swaps open from the start, the rest at the target). Its starting price is
 * set when DLMM Pro creates a pool and never changes, so it isn't read again.
 */
function openedAsBenchMadeIt(
  pool: DlmmPool,
  size: number,
  bench: OpenedPoolBench
): boolean {
  const rule = pool.activation;
  return (
    size === DLMM_POOL_HEADER_SIZE + DLMM_POOL_ACTIVATION_SIZE &&
    pool.extensions === EXTENSION_ACTIVATION_ACCESS &&
    pool.reserveX === bench.reserveX &&
    pool.reserveY === bench.reserveY &&
    rule !== null &&
    rule.whitelistedAddLiquidity === bench.tokenState &&
    rule.whitelistedRemoveLiquidity === bench.tokenState &&
    rule.whitelistedSwap === NOBODY &&
    rule.activations[0].activationMode === ACTIVATION_MODE_OPEN &&
    rule.activations[1].activationMode === ACTIVATION_MODE_BONDING_CURVE
  );
}

/**
 * The fees of the program's position in the pool at `address` of `mint`,
 * from the four accounts `dlmmFeeAccountsOf` names (see above). Null for
 * accounts that aren't that pool and its position.
 */
export function dlmmFeesOf(input: {
  address: Address;
  mint: Address;
  /** What an opened pool must still be to read as opened (`openedAsBenchMadeIt`). */
  bench: OpenedPoolBench;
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
  if (dlmmPoolOpened(header))
    return openedAsBenchMadeIt(header, poolAccount.data.length, input.bench)
      ? { opened: true }
      : null;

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
