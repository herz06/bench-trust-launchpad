/**
 * Meteora DLMM Pro's price grid, in the app's own code: the price of a tick,
 * the tick of a price, the tick array a tick is in, and the tick arrays a
 * swap has to name.
 *
 * A tick is one step of the grid: each is 0.01% above the one before, from
 * tick -443,636 to tick 443,636. A pool uses every `tickSpacing`-th of
 * them: liquidity begins and ends on those, and they are kept in tick
 * arrays of 128 usable ticks each.
 *
 * Ports of Meteora's SDK (@meteora-ag/dlmm-pro-sdk 0.2.0-rc.0), which the app
 * doesn't import because it needs web3.js v1:
 * - `sqrtPriceAtTick`: math/tick_math.ts, getSqrtPriceFromTickId;
 * - `tickAtSqrtPrice`: what tickIdFromSqrtPrice returns, found another way;
 * - `tickArrayIndexOf`: helpers/tick_array.ts, tickIndexFromId;
 * - `swapTickArrayIndexes`: quote/bitmap_traversal.ts, tickArraysForSwap.
 * ticks.test.ts holds each to what the SDK itself returned
 * (sdk-parity.vectors.json).
 *
 * Pure arithmetic. No server-only code: it runs in a browser.
 */
import {
  BITMAP_SIZE,
  MAX_SQRT_PRICE,
  MAX_TICK,
  MAX_TICK_SPACING,
  MIN_SQRT_PRICE,
  MIN_TICK,
  TICKS_PER_ARRAY,
} from "./program";

/**
 * sqrt(1.0001) to the power 2^i, for i = 0 to 18, as the SDK has them: in
 * Q96 for the ticks above 0, and their inverses in Q64 for the ticks below.
 */
const UP = [
  79232123823359799118286999567n,
  79236085330515764027303304731n,
  79244008939048815603706035061n,
  79259858533276714757314932305n,
  79291567232598584799939703904n,
  79355022692464371645785046466n,
  79482085999252804386437311141n,
  79736823300114093921829183326n,
  80248749790819932309965073892n,
  81282483887344747381513967011n,
  83390072131320151908154831281n,
  87770609709833776024991924138n,
  97234110755111693312479820773n,
  119332217159966728226237229890n,
  179736315981702064433883588727n,
  407748233172238350107850275304n,
  2098478828474011932436660412517n,
  55581415166113811149459800483533n,
  38992368544603139932233054999993551n,
];
const DOWN = [
  18445821805675392311n,
  18444899583751176498n,
  18443055278223354162n,
  18439367220385604838n,
  18431993317065449817n,
  18417254355718160513n,
  18387811781193591352n,
  18329067761203520168n,
  18212142134806087854n,
  17980523815641551639n,
  17526086738831147013n,
  16651378430235024244n,
  15030750278693429944n,
  12247334978882834399n,
  8131365268884726200n,
  3584323654723342297n,
  696457651847595233n,
  26294789957452057n,
  37481735321082n,
];

function assertTick(tick: number): void {
  if (!Number.isInteger(tick) || tick < MIN_TICK || tick > MAX_TICK)
    throw new RangeError(
      `A tick is a whole number from ${MIN_TICK} to ${MAX_TICK}`
    );
}

function assertTickSpacing(tickSpacing: number): void {
  if (
    !Number.isInteger(tickSpacing) ||
    tickSpacing < 1 ||
    tickSpacing > MAX_TICK_SPACING
  )
    throw new RangeError(
      `A tick spacing is a whole number from 1 to ${MAX_TICK_SPACING}`
    );
}

/**
 * A tick's price: sqrt(lamports per base unit) in Q64.64, exactly as DLMM
 * Pro works it out. The program stores this number in a tick when the tick
 * is first used, and a pool created at a tick starts at it.
 *
 * The price is 1.0001^(tick / 2), built up from the tick's bits: one
 * constant for each bit that is set, multiplied in and rounded down after
 * each. Above 0 the product runs in Q96 and is cut to Q64 at the end; below
 * 0 it runs in Q64 with the inverse constants.
 */
export function sqrtPriceAtTick(tick: number): bigint {
  assertTick(tick);
  if (tick >= 0) {
    let ratio = tick & 1 ? UP[0] : 1n << 96n;
    for (let bit = 1; bit < UP.length; bit++)
      if (tick & (1 << bit)) ratio = (ratio * UP[bit]) >> 96n;
    return ratio >> 32n;
  }
  const distance = -tick;
  let ratio = distance & 1 ? DOWN[0] : 1n << 64n;
  for (let bit = 1; bit < DOWN.length; bit++)
    if (distance & (1 << bit)) ratio = (ratio * DOWN[bit]) >> 64n;
  return ratio;
}

/**
 * The tick a price is in: the highest tick whose price is no higher. That
 * is what the SDK's tickIdFromSqrtPrice returns (the vectors' script checks
 * it for every price it writes); the SDK gets there with a logarithm, this
 * by halving the grid, 20 tick prices at most.
 *
 * Throws for a price outside the grid.
 */
export function tickAtSqrtPrice(sqrtPrice: bigint): number {
  if (sqrtPrice < MIN_SQRT_PRICE || sqrtPrice > MAX_SQRT_PRICE)
    throw new RangeError("A price outside DLMM Pro's grid");
  let low = MIN_TICK;
  let high = MAX_TICK;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (sqrtPriceAtTick(middle) <= sqrtPrice) low = middle;
    else high = middle - 1;
  }
  return low;
}

/** Whether a pool of this tick spacing can use the tick. */
export function isUsableTick(tick: number, tickSpacing: number): boolean {
  assertTickSpacing(tickSpacing);
  return (
    Number.isInteger(tick) &&
    tick >= MIN_TICK &&
    tick <= MAX_TICK &&
    tick % tickSpacing === 0
  );
}

/** The highest tick a pool of this tick spacing can use: the top of Bench's range. */
export function topUsableTick(tickSpacing: number): number {
  assertTickSpacing(tickSpacing);
  return Math.floor(MAX_TICK / tickSpacing) * tickSpacing;
}

/**
 * Which of a pool's tick arrays a tick is in: array 0 begins at tick 0,
 * each holds 128 usable ticks, and the arrays below 0 count down from -1.
 */
export function tickArrayIndexOf(tick: number, tickSpacing: number): number {
  if (!Number.isInteger(tick)) throw new RangeError("A tick is a whole number");
  assertTickSpacing(tickSpacing);
  return Math.floor(Math.floor(tick / tickSpacing) / TICKS_PER_ARRAY);
}

/** Whether a pool's own bitmap has a bit for the tick array. */
export function inPoolBitmap(tickArrayIndex: number): boolean {
  return tickArrayIndex >= -BITMAP_SIZE && tickArrayIndex < BITMAP_SIZE;
}

/**
 * The next tick array with liquidity or orders, from tick array `from` on
 * (itself included), in the direction a trade moves the price: down for a
 * sale, up for a buy. Null if there is none.
 *
 * `bitmap` is the pool's own, which covers tick arrays -512 to 511. The
 * SDK goes on into the pool's bitmap extension where the pool has one;
 * this doesn't, see `swapTickArrayIndexes`.
 */
function nextTickArray(
  bitmap: bigint,
  from: number,
  down: boolean
): number | null {
  let start = from;
  if (!inPoolBitmap(start)) {
    // Outside the bitmap there is nothing, so only a start on the far side
    // of it has anything ahead: the bitmap's nearest end.
    const towards = down ? start >= BITMAP_SIZE : start < -BITMAP_SIZE;
    if (!towards) return null;
    start = down ? BITMAP_SIZE - 1 : -BITMAP_SIZE;
  }
  const offset = BigInt(start + BITMAP_SIZE);
  if (down) {
    // The highest bit at or below the start.
    const below = bitmap & ((1n << (offset + 1n)) - 1n);
    if (below === 0n) return null;
    return below.toString(2).length - 1 - BITMAP_SIZE;
  }
  // The lowest bit at or above the start.
  const above = bitmap >> offset;
  if (above === 0n) return null;
  return start + (above & -above).toString(2).length - 1;
}

/**
 * The tick arrays a swap names, in the order the program walks them: from
 * the tick array of the current price, each further one that holds
 * liquidity or orders, down for a sale and up for a buy, `most` at most
 * (the SDK's own default is 3).
 *
 * In a Bench pool only two tick arrays hold anything, the floor's and the
 * top's, so a sale names the floor's and a buy the floor's and the top's,
 * or the top's alone once the price has left the floor's tick array.
 *
 * It reads the pool's own bitmap only. That is all there is in a pool
 * whose usable ticks all lie in tick arrays -512 to 511, which is every
 * pool with a tick spacing of 7 or more: its bitmap extension, if a
 * stranger created one, stays empty. (Whether a swap must name that
 * extension is another matter: it must whenever the pool says it has one,
 * `isBitmapExtensionInitialized`.)
 */
export function swapTickArrayIndexes(
  pool: {
    tickCurrentId: number;
    tickSpacing: number;
    tickArrayBitmap: bigint;
  },
  side: "buy" | "sell",
  most: number = 3
): number[] {
  if (!Number.isInteger(most) || most <= 0)
    throw new RangeError("A swap names at least one tick array");
  const down = side === "sell";
  const indexes: number[] = [];
  let index = nextTickArray(
    pool.tickArrayBitmap,
    tickArrayIndexOf(pool.tickCurrentId, pool.tickSpacing),
    down
  );
  while (index !== null) {
    indexes.push(index);
    if (indexes.length === most) break;
    index = nextTickArray(
      pool.tickArrayBitmap,
      down ? index - 1 : index + 1,
      down
    );
  }
  return indexes;
}

/** The pool's bitmap with exactly these tick arrays in it. */
export function tickArrayBitmapOf(indexes: readonly number[]): bigint {
  let bitmap = 0n;
  for (const index of indexes) {
    if (!Number.isInteger(index) || !inPoolBitmap(index))
      throw new RangeError("A tick array outside the pool's bitmap");
    bitmap |= 1n << BigInt(index + BITMAP_SIZE);
  }
  return bitmap;
}

/** The tick arrays in a pool's bitmap, lowest first. */
export function tickArraysInBitmap(bitmap: bigint): number[] {
  const indexes: number[] = [];
  for (let rest = bitmap, offset = 0; rest > 0n; rest >>= 1n, offset++)
    if (rest & 1n) indexes.push(offset - BITMAP_SIZE);
  return indexes;
}
