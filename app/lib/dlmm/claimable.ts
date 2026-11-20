/**
 * The trading fees a position on Meteora DLMM Pro can claim, worked out
 * from the pool, the position and the two ticks of its range, so a page
 * shows the figure before a claim is sent. The DAMM v2 side is
 * ../claim-fees/claimable.ts.
 *
 * DLMM Pro counts fees per unit of liquidity in counters that only grow
 * (and wrap around at 2^128): one for the whole pool, and in every tick
 * what was earned on the far side of it. What was earned inside a range is
 * the pool's counter less what lies below the range and above it. A
 * position slot remembers that figure from when its fees were last
 * counted, and is owed its liquidity times what it grew by since, on top
 * of what was pending then.
 *
 * Ports of Meteora's SDK (@meteora-ag/dlmm-pro-sdk 0.1.3, which the app
 * doesn't import: it needs web3.js v1): helpers/position_fees.ts,
 * getFeeGrowthInside and getPendingFees, and services/position.ts,
 * claimableFees. claimable.test.ts holds them to what the SDK's own client
 * said of the same account bytes (sdk-parity.vectors.json).
 *
 * Pure arithmetic on bigints. No server-only code: it runs in a browser.
 */
import type { DlmmPositionArray, DlmmPositionSlot } from "./accounts";
import { slotLiquidity, type DlmmBenchPool } from "./pool";

const U64_MAX = (1n << 64n) - 1n;
const U128_MAX = (1n << 128n) - 1n;

/** A counter's difference, as the program takes it: around the end of 128 bits. */
const wrapping = (difference: bigint) => BigInt.asUintN(128, difference);

/** What a range's fees are counted from, at one of its two ticks. */
export type TickFeeGrowth = {
  tick: number;
  /** All liquidity on the tick: a tick that holds none has no counters to speak of. */
  liquidityGross: bigint;
  feeGrowthOutsideX: bigint;
  feeGrowthOutsideY: bigint;
};

/** Fee growth inside a range, in token X and token Y: counters of 128 bits scaled by 2^64. */
export type FeeGrowth = { x: bigint; y: bigint };

/**
 * The fees one unit of liquidity has earned inside a range since the pool
 * began: the pool's counter, less what was earned below the range's lower
 * tick and above its upper one.
 *
 * A tick keeps what was earned on the far side of it from the current
 * price. So below the lower tick is that tick's own figure while the price
 * is at or above it, and the pool's counter less that figure while the
 * price is below; above the upper tick the other way round. A tick that
 * holds no liquidity counts as if everything had been earned below it.
 */
export function feeGrowthInside(input: {
  /** The pool's current tick. */
  tickCurrent: number;
  lower: TickFeeGrowth;
  upper: TickFeeGrowth;
  feeGrowthGlobalX: bigint;
  feeGrowthGlobalY: bigint;
}): FeeGrowth {
  const { tickCurrent, lower, upper } = input;
  const inside = (
    global: bigint,
    lowerOutside: bigint,
    upperOutside: bigint
  ) => {
    const below =
      lower.liquidityGross === 0n
        ? global
        : tickCurrent < lower.tick
          ? wrapping(global - lowerOutside)
          : lowerOutside;
    const above =
      upper.liquidityGross === 0n
        ? 0n
        : tickCurrent < upper.tick
          ? upperOutside
          : wrapping(global - upperOutside);
    return wrapping(wrapping(global - below) - above);
  };
  return {
    x: inside(
      input.feeGrowthGlobalX,
      lower.feeGrowthOutsideX,
      upper.feeGrowthOutsideX
    ),
    y: inside(
      input.feeGrowthGlobalY,
      lower.feeGrowthOutsideY,
      upper.feeGrowthOutsideY
    ),
  };
}

/** Fees in the token's base units (token X) and in lamports (token Y, wrapped SOL). */
export type DlmmFees = { tokens: bigint; lamports: bigint };

/**
 * What a claim would pay one slot of a position: what was pending when its
 * fees were last counted, and its liquidity of every kind times the growth
 * inside its range since, divided by 2^64 and rounded down.
 *
 * Throws where the program would: for more than a u64 holds.
 */
export function pendingFees(
  slot: DlmmPositionSlot,
  inside: FeeGrowth
): DlmmFees {
  const liquidity = slotLiquidity(slot);
  if (liquidity > U128_MAX)
    throw new RangeError("A position's liquidity is a u128");
  const owed = (growth: bigint, checkpoint: bigint, pending: bigint) => {
    const earned = (liquidity * wrapping(growth - checkpoint)) >> 64n;
    if (earned > U64_MAX || pending + earned > U64_MAX)
      throw new RangeError("More fees than a u64 holds");
    return pending + earned;
  };
  return {
    tokens: owed(inside.x, slot.feeGrowthCheckpointX, slot.feePendingX),
    lamports: owed(inside.y, slot.feeGrowthCheckpointY, slot.feePendingY),
  };
}

/**
 * What a claim of everything would pay the position of a Bench pool: the
 * fees of its range, and whatever is pending in a slot that holds nothing.
 * A Bench pool takes its fee in SOL only, so `tokens` stays 0 there.
 *
 * Throws for a position that isn't the pool's, or that has liquidity in
 * another range than the pool's: that isn't the program's position.
 */
export function claimableFees(
  pool: DlmmBenchPool,
  position: DlmmPositionArray
): DlmmFees {
  if (position.pool !== pool.address)
    throw new Error("The position isn't this pool's");
  const end = (which: DlmmBenchPool["floor"]): TickFeeGrowth => ({
    tick: which.tick,
    // Both of the range's ticks hold exactly the range's liquidity.
    liquidityGross: pool.liquidity,
    feeGrowthOutsideX: which.feeGrowthOutsideX,
    feeGrowthOutsideY: which.feeGrowthOutsideY,
  });
  const inside = feeGrowthInside({
    tickCurrent: pool.tickCurrent,
    lower: end(pool.floor),
    upper: end(pool.top),
    feeGrowthGlobalX: pool.feeGrowthGlobalX,
    feeGrowthGlobalY: pool.feeGrowthGlobalY,
  });
  let tokens = 0n;
  let lamports = 0n;
  for (const slot of position.slots) {
    let fees: DlmmFees = {
      tokens: slot.feePendingX,
      lamports: slot.feePendingY,
    };
    // A slot that holds nothing earns nothing: only what is pending.
    if (slotLiquidity(slot) !== 0n) {
      if (
        slot.tickLowerId !== pool.floor.tick ||
        slot.tickUpperId !== pool.top.tick
      )
        throw new Error("The position has liquidity outside the pool's range");
      fees = pendingFees(slot, inside);
    }
    tokens += fees.tokens;
    lamports += fees.lamports;
  }
  if (tokens > U64_MAX || lamports > U64_MAX)
    throw new RangeError("More fees than a u64 holds");
  return { tokens, lamports };
}
