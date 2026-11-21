/**
 * A Bench token's pool on Meteora DLMM Pro, read from its accounts: the
 * pool and the two tick arrays that hold its range, and the program's
 * position where that was read too.
 *
 * Everything else in this folder that counts money (quote.ts, claimable.ts,
 * numbers.ts, swap.ts) takes a `DlmmBenchPool` and nothing else, and the
 * only way to one is `benchPoolOf`. It hands one out only for a pool shaped
 * the way Bench's program creates and leaves its DLMM Pro pools:
 * - DLMM Pro's own account, a pool of the launched token (token X) against
 *   wrapped SOL (token Y), both classic SPL tokens;
 * - the access rule and no other extension, with swaps open from the start;
 * - Bench's fee: the linear market-cap schedule with Bench's values and the
 *   step that follows from the pool's own starting price, running for good
 *   from a creation counted in seconds, taken in SOL only, with no fee for
 *   volatility on top;
 * - swaps not switched off;
 * - one range and nothing else: the pool's bitmap names exactly two tick
 *   arrays, the lower one holds one tick with liquidity beginning on it
 *   (the floor), the upper one one tick with the same liquidity ending on
 *   it (the top, the highest tick the pool can use), no order waits at
 *   either, and every other tick in the two arrays is empty;
 * - the fee schedule starts at the floor's price;
 * - a price, a current tick and an active liquidity that fit that range.
 * For any other pool the arithmetic here would be wrong without saying so,
 * so there is no quote for it at all.
 *
 * A pool can stand in three ways, and all three are Bench pools:
 * - inside the range, where the range's liquidity is active;
 * - below it: after a sale that took exactly everything down to the floor,
 *   the price is the floor's, the current tick is the one below the
 *   floor's and nothing is active, until the next buy. (A price below the
 *   floor's reads the same way. No Bench pool gets there, because nothing
 *   is ever below its floor to sell into.)
 * - above it: bought empty, the price at the top's and nothing active.
 *   Under a 100 SOL template that costs about 296,000 SOL for every token
 *   the range holds on the floor, so only a pool that a pull left with
 *   next to nothing could ever get there.
 * So the range's liquidity is read from the floor's tick, never from the
 * pool's own `liquidity`, which is 0 outside the range.
 *
 * Not checked here: who the access rule lets in and whether its target is
 * reached (the pool's `activation` says; a launch's read-back wants that),
 * and the pool's type. Neither changes what a trade fills for. The type
 * does change who gets which part of the fee (`launchPool`). Whether the
 * target was reached is carried along as `opened`: such a pool trades as
 * before for as long as Bench's range is all that is in it, but Bench's
 * program refuses its pull and Bench's collection for good, and the owner's
 * claim of it pays only what waits in the token's SOL vault
 * (docs/dlmm-pro.md, section 2, item 6).
 *
 * No server-only code: it runs in a browser.
 */
import type { Address } from "@solana/kit";
import { WSOL_MINT_ADDRESS } from "../launch-addresses";
import {
  decodeDlmmPool,
  decodeDlmmPositionArray,
  decodeDlmmTickArray,
  type DlmmPool,
  type DlmmPositionArray,
  type DlmmPositionSlot,
  type DlmmTick,
  type DlmmTickArray,
} from "./accounts";
import {
  BENCH_FEE_CLIFF_NUMERATOR,
  BENCH_FEE_EXPIRATION,
  BENCH_FEE_NUMBER_OF_PERIOD,
  BENCH_FEE_REDUCTION_FACTOR,
  decodeMarketCapScheduler,
  type MarketCapScheduler,
} from "./fee";
import { benchFeeStep } from "./launch-template";
import {
  ACTIVATION_MODE_BONDING_CURVE,
  ACTIVATION_MODE_OPEN,
  ACTIVATION_TYPE_TIMESTAMP,
  BASE_FEE_MARKET_CAP_LINEAR,
  COLLECT_FEE_ONLY_Y,
  DLMM_PRO_PROGRAM_ADDRESS,
  EXTENSION_ACTIVATION_ACCESS,
  MAX_TICK_SPACING,
  POOL_STATUS_SWAPS_OFF,
  POOL_TYPE_LAUNCH,
  TOKEN_FLAG_SPL_TOKEN,
  type DlmmAccount,
} from "./program";
import {
  isUsableTick,
  sqrtPriceAtTick,
  swapTickArrayIndexes,
  tickArrayBitmapOf,
  tickArrayIndexOf,
  tickArraysInBitmap,
  topUsableTick,
} from "./ticks";

/** An address of all zeroes: how DLMM Pro writes "nobody". */
/** The address an access rule names where it names nobody. */
export const NOBODY = "11111111111111111111111111111111" as Address;

/** One end of the range: the floor or the top. */
export type DlmmRangeEnd = {
  tick: number;
  /** The tick's price as the pool keeps it: sqrt(lamports per base unit) in Q64.64. */
  sqrtPrice: bigint;
  /** The tick array the tick is in. */
  tickArrayIndex: number;
  /** The tick's fee counters (claimable.ts). */
  feeGrowthOutsideX: bigint;
  feeGrowthOutsideY: bigint;
};

/** A Bench token's pool on DLMM Pro, checked. Only `benchPoolOf` makes one. */
export type DlmmBenchPool = {
  /** Which AMM the pool is on: what tells this from a DAMM v2 pool. */
  readonly amm: "dlmm";
  readonly address: Address;
  /** The launched token, the pool's token X. Token Y is wrapped SOL. */
  readonly mint: Address;
  /** The pool's own accounts for the token and for wrapped SOL. */
  readonly reserveX: Address;
  readonly reserveY: Address;
  readonly tickSpacing: number;
  /** Where the range begins: the token's starting price, which a pull returns to. */
  readonly floor: DlmmRangeEnd;
  /** Where the range ends: the highest tick the pool can use. */
  readonly top: DlmmRangeEnd;
  /**
   * The range's liquidity: the program's position. Scaled by 2^64 less
   * than DAMM v2's, so an amount of SOL is `liquidity * sqrtPrice / 2^64`.
   */
  readonly liquidity: bigint;
  /** What the pool counts as active at its price: `liquidity` inside the range, 0 outside. */
  readonly activeLiquidity: bigint;
  /** The current price: sqrt(lamports per base unit) in Q64.64. */
  readonly sqrtPrice: bigint;
  readonly tickCurrent: number;
  /** Bench's fee schedule, which starts at the floor's price. */
  readonly fee: MarketCapScheduler;
  /** The pool's fee counters (claimable.ts). */
  readonly feeGrowthGlobalX: bigint;
  readonly feeGrowthGlobalY: bigint;
  /** A stranger gave the pool a bitmap extension: a swap must then name it (swap.ts). */
  readonly bitmapExtensionInitialized: boolean;
  /** What decides the parts of a trade's fee (fee.ts: splitFee). */
  readonly partnerFeeBps: number;
  readonly hasPartner: boolean;
  readonly launchPool: boolean;
  /**
   * DLMM Pro opened the pool to everyone (`dlmmPoolOpened`): a buy took its
   * price to the access rule's target. It trades as before, but nothing of
   * it can be pulled, and none of its fees claimed, any more.
   */
  readonly opened: boolean;
};

/**
 * Whether DLMM Pro has opened a pool to everyone: a swap took its price to
 * the access rule's target, which DLMM Pro then marks as reached, for good.
 * Read from the pool account itself, so it is known also once the pool no
 * longer reads as Bench's (anyone may add liquidity to it from then on).
 * Bench's program refuses such a pool's pull and Bench's collection
 * (`UnexpectedDlmmPool`); the owner's claim makes no call into it and pays
 * only what waits in the token's SOL vault (docs/dlmm-pro.md, section 2,
 * item 6).
 */
export function dlmmPoolOpened(pool: Pick<DlmmPool, "activation">): boolean {
  return pool.activation?.target?.reached === true;
}

/**
 * Whether Meteora's operators have switched anything off in the pool
 * (`set_pool_status`: swaps, adding liquidity, or a bit this app doesn't
 * know). DLMM Pro then refuses a pull, which needs a swap, a limit order and
 * an add, in each such state ("InvalidActivationAccess"); trades only while
 * swaps are off. Fee claims and Bench's collections go on: DLMM Pro's
 * `claim_fee` takes a paused pool (both tested on a local chain with
 * mainnet's DLMM Pro build, 2026-11-21: tests/dlmm-e2e/pull.e2e.test.ts).
 */
export function dlmmPoolPaused(pool: Pick<DlmmPool, "poolStatus">): boolean {
  return pool.poolStatus !== 0;
}

/** Why a pool isn't one Bench quotes. */
export type BenchPoolRefusal =
  /** Not there, not DLMM Pro's, or not a pool account. */
  | "not-a-pool"
  /** Not the token against wrapped SOL, or not classic SPL tokens. */
  | "other-tokens"
  /** Not the access rule alone, with swaps open from the start. */
  | "other-access"
  /** Not Bench's fee schedule, in SOL, without a fee for volatility. */
  | "other-fee"
  /** The pool's swaps are switched off. */
  | "swaps-off"
  /** The tick arrays aren't the pool's two, or hold more than one range, or an order. */
  | "other-liquidity"
  /** The range isn't a floor the pool can use up to its highest tick, the schedule's start at the floor. */
  | "other-range"
  /** The price, the current tick and the active liquidity don't fit the range. */
  | "inconsistent"
  /** The position read isn't the range's own. */
  | "other-position";

export type BenchPoolInput = {
  /** The pool's address. */
  address: Address;
  /** The launched token. */
  mint: Address;
  /** The pool account, as read; null if nothing is there. */
  pool: DlmmAccount | null;
  /** The tick array of the floor, and the tick array of the top. */
  floorTickArray: DlmmAccount | null;
  topTickArray: DlmmAccount | null;
  /**
   * The program's position, where it was read: its liquidity must then be
   * exactly the range's. Left out by a page that only trades.
   */
  position?: DlmmAccount | null;
};

/** A slot's liquidity of every kind (the SDK's positionTotalLiquidity). */
export function slotLiquidity(slot: DlmmPositionSlot): bigint {
  return (
    slot.permanentLockedLiquidity +
    slot.unlockedLiquidity +
    slot.vestingLiquidity
  );
}

/** `account`'s data if DLMM Pro owns it. */
function owned(account: DlmmAccount | null | undefined): Uint8Array | null {
  return account && account.owner === DLMM_PRO_PROGRAM_ADDRESS
    ? account.data
    : null;
}

function decoded<T>(
  account: DlmmAccount | null | undefined,
  decode: (data: Uint8Array) => T
): T | null {
  const data = owned(account);
  if (!data) return null;
  try {
    return decode(data);
  } catch {
    return null;
  }
}

/** Bench's schedule in the pool, or null if the pool charges its fee another way. */
function benchFee(pool: DlmmPool): MarketCapScheduler | null {
  const { baseFee, dynamicFee } = pool.feeConfig;
  if (
    baseFee.baseFeeMode !== BASE_FEE_MARKET_CAP_LINEAR ||
    dynamicFee.initialized !== 0 ||
    pool.collectFeeMode !== COLLECT_FEE_ONLY_Y ||
    // The schedule's length is counted in the pool's time unit.
    pool.activationType !== ACTIVATION_TYPE_TIMESTAMP ||
    // The bytes after the schedule's fields.
    baseFee.data.subarray(26).some((byte) => byte !== 0)
  )
    return null;
  const fee = decodeMarketCapScheduler(baseFee.data);
  if (
    fee.cliffFeeNumerator !== BENCH_FEE_CLIFF_NUMERATOR ||
    fee.reductionFactor !== BENCH_FEE_REDUCTION_FACTOR ||
    fee.numberOfPeriod !== BENCH_FEE_NUMBER_OF_PERIOD ||
    fee.schedulerExpirationDuration !== BENCH_FEE_EXPIRATION ||
    fee.sqrtPriceStepBps !== benchFeeStep(pool.initSqrtPrice)
  )
    return null;
  return fee;
}

/** A tick that liquidity begins or ends on, or that an order waits at. */
function inUse(tick: DlmmTick): boolean {
  return (
    tick.liquidityGross !== 0n || tick.liquidityNet !== 0n || hasOrder(tick)
  );
}

/** An order a swap would meet at the tick: one waiting, or one partly filled. */
function hasOrder(tick: DlmmTick): boolean {
  return (
    tick.openOrderAmount !== 0n || tick.processedOrderRemainingAmount !== 0n
  );
}

/** The one tick in use of a tick array of this pool; null if it isn't that array or holds more or fewer. */
function onlyTick(
  array: DlmmTickArray | null,
  pool: Address,
  index: number
): DlmmTick | null {
  if (!array || array.pool !== pool || array.tickIndex !== index) return null;
  const used = array.ticks.filter(inUse);
  return used.length === 1 ? used[0] : null;
}

/** How a pool's status is taken: what Meteora's operators switched off in it. */
export type BenchPoolOptions = {
  /**
   * Read the pool whatever its status. What Meteora's operators can switch
   * off (`set_pool_status`: swaps, adding liquidity) touches no fee counter,
   * so the fees of a paused pool read as those of an open one, and they can
   * be claimed all the same (fee-read.ts; `dlmmPoolPaused`). Left out, a
   * pool whose swaps are off isn't one Bench quotes ("swaps-off").
   */
  anyStatus?: boolean;
};

/**
 * A pool read as Bench's, or why it isn't one. `benchPoolOf` is this
 * without the reason; a check that has to say what is wrong (a launch's
 * read-back) uses this.
 */
export function inspectBenchPool(
  input: BenchPoolInput,
  options: BenchPoolOptions = {}
): { pool: DlmmBenchPool } | { pool: null; refusal: BenchPoolRefusal } {
  const refuse = (refusal: BenchPoolRefusal) => ({ pool: null, refusal });
  const { address, mint } = input;

  const pool = decoded(input.pool, decodeDlmmPool);
  if (!pool) return refuse("not-a-pool");
  if (
    pool.tokenXMint !== mint ||
    pool.tokenYMint !== WSOL_MINT_ADDRESS ||
    pool.tokenXFlag !== TOKEN_FLAG_SPL_TOKEN ||
    pool.tokenYFlag !== TOKEN_FLAG_SPL_TOKEN
  )
    return refuse("other-tokens");
  // With rewards every tick would be longer than it is read here. And only
  // these two slots leave swaps open whatever the time.
  if (
    pool.extensions !== EXTENSION_ACTIVATION_ACCESS ||
    !pool.activation ||
    pool.activation.activations[0].activationMode !== ACTIVATION_MODE_OPEN ||
    pool.activation.activations[1].activationMode !==
      ACTIVATION_MODE_BONDING_CURVE
  )
    return refuse("other-access");
  const fee = benchFee(pool);
  if (!fee) return refuse("other-fee");
  if (!options.anyStatus && pool.poolStatus & POOL_STATUS_SWAPS_OFF)
    return refuse("swaps-off");

  // One range: two tick arrays, one tick in use in each.
  const arrays = tickArraysInBitmap(pool.tickArrayBitmap);
  if (arrays.length !== 2) return refuse("other-liquidity");
  const [floorIndex, topIndex] = arrays;
  const floor = onlyTick(
    decoded(input.floorTickArray, decodeDlmmTickArray),
    address,
    floorIndex
  );
  const top = onlyTick(
    decoded(input.topTickArray, decodeDlmmTickArray),
    address,
    topIndex
  );
  if (!floor || !top) return refuse("other-liquidity");
  const liquidity = floor.liquidityGross;
  if (
    liquidity <= 0n ||
    floor.liquidityNet !== liquidity ||
    top.liquidityGross !== liquidity ||
    top.liquidityNet !== -liquidity ||
    hasOrder(floor) ||
    hasOrder(top)
  )
    return refuse("other-liquidity");

  const spacing = pool.tickSpacing;
  if (
    spacing < 1 ||
    spacing > MAX_TICK_SPACING ||
    !isUsableTick(floor.tickId, spacing) ||
    top.tickId !== topUsableTick(spacing) ||
    floor.tickId >= top.tickId ||
    tickArrayIndexOf(floor.tickId, spacing) !== floorIndex ||
    tickArrayIndexOf(top.tickId, spacing) !== topIndex ||
    floor.sqrtPrice !== sqrtPriceAtTick(floor.tickId) ||
    top.sqrtPrice !== sqrtPriceAtTick(top.tickId) ||
    pool.initSqrtPrice !== floor.sqrtPrice
  )
    return refuse("other-range");

  const { tickCurrentId: tick, sqrtPrice: price, liquidity: active } = pool;
  const fits =
    tick < floor.tickId
      ? active === 0n && price <= floor.sqrtPrice
      : tick < top.tickId
        ? active === liquidity &&
          price >= floor.sqrtPrice &&
          price <= top.sqrtPrice
        : active === 0n && price >= top.sqrtPrice;
  if (!fits) return refuse("inconsistent");

  if (input.position !== undefined) {
    const position = decoded(input.position, decodeDlmmPositionArray);
    if (!position || !isRangeOf(position, address, floor, top, liquidity))
      return refuse("other-position");
  }

  return {
    pool: {
      amm: "dlmm",
      address,
      mint,
      reserveX: pool.reserveX,
      reserveY: pool.reserveY,
      tickSpacing: spacing,
      floor: {
        tick: floor.tickId,
        sqrtPrice: floor.sqrtPrice,
        tickArrayIndex: floorIndex,
        feeGrowthOutsideX: floor.feeGrowthOutsideX,
        feeGrowthOutsideY: floor.feeGrowthOutsideY,
      },
      top: {
        tick: top.tickId,
        sqrtPrice: top.sqrtPrice,
        tickArrayIndex: topIndex,
        feeGrowthOutsideX: top.feeGrowthOutsideX,
        feeGrowthOutsideY: top.feeGrowthOutsideY,
      },
      liquidity,
      activeLiquidity: active,
      sqrtPrice: price,
      tickCurrent: tick,
      fee,
      feeGrowthGlobalX: pool.feeGrowthGlobalX,
      feeGrowthGlobalY: pool.feeGrowthGlobalY,
      bitmapExtensionInitialized: pool.isBitmapExtensionInitialized === 1,
      partnerFeeBps: pool.partnerFeeBps,
      hasPartner: pool.poolPartner.partner !== NOBODY,
      launchPool: pool.poolType === POOL_TYPE_LAUNCH,
      opened: dlmmPoolOpened(pool),
    },
  };
}

/** The position is this pool's, and its one range with anything in it is the pool's range, whole. */
function isRangeOf(
  position: DlmmPositionArray,
  pool: Address,
  floor: DlmmTick,
  top: DlmmTick,
  liquidity: bigint
): boolean {
  if (position.pool !== pool) return false;
  const used = position.slots.filter((slot) => slotLiquidity(slot) !== 0n);
  return (
    used.length === 1 &&
    used[0].tickLowerId === floor.tickId &&
    used[0].tickUpperId === top.tickId &&
    slotLiquidity(used[0]) === liquidity
  );
}

/**
 * The pool as Bench's, or null for any pool that isn't shaped like one
 * (see the top of this file). Never throws: accounts that aren't what they
 * should be are a pool Bench doesn't quote.
 */
export function benchPoolOf(
  input: BenchPoolInput,
  options: BenchPoolOptions = {}
): DlmmBenchPool | null {
  return inspectBenchPool(input, options).pool;
}

/**
 * The tick arrays a trade on the pool names, as their indexes, in the
 * order the swap walks them (ticks.ts: swapTickArrayIndexes): the floor's
 * for a sale; for a buy the floor's and the top's while the price is in
 * the floor's tick array, the top's alone above it.
 */
export function swapTickArraysOf(
  pool: DlmmBenchPool,
  side: "buy" | "sell"
): number[] {
  return swapTickArrayIndexes(
    {
      tickCurrentId: pool.tickCurrent,
      tickSpacing: pool.tickSpacing,
      tickArrayBitmap: tickArrayBitmapOf([
        pool.floor.tickArrayIndex,
        pool.top.tickArrayIndex,
      ]),
    },
    side
  );
}
