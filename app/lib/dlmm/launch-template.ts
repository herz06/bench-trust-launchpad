/**
 * The template of a Bench token launched on Meteora DLMM Pro: what follows
 * from the starting market cap M0 and the pool's tick spacing, on DLMM
 * Pro's price grid.
 *
 * A DLMM Pro range begins on a tick the pool can use, so a token can't
 * start at exactly M0: it starts on the usable tick nearest to M0's price,
 * the floor. Everything else is taken from the floor, not from M0:
 * - the range runs from the floor to the highest tick the pool can use;
 * - the "snapped" starting market cap is the floor's price times the supply;
 * - the fee's step is the one that takes the fee to its lowest at 98,240
 *   SOL of market cap, counted from the snapped start;
 * - the pool is closed to everyone but Bench's program by a target no swap
 *   reaches: the top's price, as basis points of the floor's;
 * - the whole supply goes in from the floor up, tokens only, and the
 *   trusted sale's SOL then buys along that curve. (Since the launch's
 *   guard, 2026-12-11, the supply goes in in two steps: the guard first,
 *   out again and in with the rest. Its way in and out can leave a base
 *   unit in the pool, and a stranger can have bought some of it in between,
 *   so a launched pool's liquidity is the template's or a little less:
 *   `dlmmTokensLiquidity`.)
 *
 * The program works the same numbers out when the admin sets the template
 * and refuses any other. Integer math only. The tick prices are ticks.ts's,
 * the liquidity is the SDK's getLiquidityFromAmounts for a range above the
 * price, and launch-template.test.ts holds each number to what Meteora's
 * SDK gave for it (sdk-parity.vectors.json).
 *
 * No server-only code: it runs in a browser.
 */
import { LAUNCH_GUARD_TOKENS } from "../../generated/bench";
import {
  FEE_FLOOR_MARKET_CAP,
  FEE_NUMBER_OF_PERIODS,
  TOTAL_SUPPLY,
  isqrt,
  presaleFee,
  startingSqrtPrice,
} from "../launch-template";
import { MAX_BASIS_POINT, MAX_TICK_SPACING } from "./program";
import {
  isUsableTick,
  sqrtPriceAtTick,
  tickArrayIndexOf,
  tickAtSqrtPrice,
  topUsableTick,
} from "./ticks";

const U64_MAX = (1n << 64n) - 1n;

export type DlmmLaunchTemplate = {
  /** M0 as asked for, in lamports. */
  startingMarketCap: bigint;
  tickSpacing: number;
  /** The tick M0's exact price is in. */
  exactTick: number;
  /** The usable tick nearest to it, the lower one where two are as near: the floor. */
  floorTick: number;
  /** The highest usable tick: the top of the range. */
  topTick: number;
  /** The two ticks' prices: sqrt(lamports per base unit) in Q64.64. */
  floorSqrtPrice: bigint;
  topSqrtPrice: bigint;
  /** The market cap at the floor, in lamports: what a token really starts at. */
  snappedStartingMarketCap: bigint;
  /**
   * The closed pool's target: the top's price as basis points of the
   * floor's, rounded down. The pool opens to everyone only once a swap has
   * taken the price there, which means buying the whole range.
   */
  targetIncreaseBps: bigint;
  /** The fee schedule's `sqrtPriceStepBps`. */
  feeSqrtPriceStepBps: number;
  /**
   * The liquidity of the whole supply from the floor to the top, tokens
   * only: the most a launch leaves in the position.
   */
  launchLiquidity: bigint;
  /** The tick arrays of the floor and of the top. */
  floorTickArrayIndex: number;
  topTickArrayIndex: number;
};

/** The market cap, in lamports, at a pool price: `sqrtPrice^2 * supply / 2^128`. */
function marketCapAt(sqrtPrice: bigint): bigint {
  return (sqrtPrice * sqrtPrice * TOTAL_SUPPLY) >> 128n;
}

/**
 * The fee step of a pool that starts at `floorSqrtPrice`: the largest with
 * `(10,000 + 19 * step)^2 * snapped <= 98,240 SOL * 10^8`, where `snapped`
 * is the market cap at that price. Null where there is none: a start at or
 * above the market cap at which the fee is at its lowest, or no start at
 * all.
 */
export function benchFeeStep(floorSqrtPrice: bigint): number | null {
  const snapped = marketCapAt(floorSqrtPrice);
  if (snapped <= 0n) return null;
  const top = isqrt((FEE_FLOOR_MARKET_CAP * 100_000_000n) / snapped);
  const step = (top - MAX_BASIS_POINT) / FEE_NUMBER_OF_PERIODS;
  return step >= 1n && step <= 0xffff_ffffn ? Number(step) : null;
}

/**
 * The template for a starting market cap of `startingMarketCap` lamports
 * in a pool of `tickSpacing`:
 * - the exact price is `floor(sqrt(M0 * 2^128 / supply))`, the price at
 *   M0 (`startingSqrtPrice`), and `exactTick` the tick it is in;
 * - `floorTick` is the multiple of the tick spacing nearest to `exactTick`,
 *   the lower one where two are as near;
 * - `topTick` is the highest multiple of the tick spacing on the grid;
 * - `launchLiquidity = floor(supply * floor * top / (top - floor)) / 2^64`,
 *   rounded down again.
 */
export function dlmmLaunchTemplate(
  startingMarketCap: bigint,
  tickSpacing: number
): DlmmLaunchTemplate {
  if (startingMarketCap <= 0n || startingMarketCap > U64_MAX)
    throw new Error("The starting market cap must be a positive u64");
  if (
    !Number.isInteger(tickSpacing) ||
    tickSpacing < 1 ||
    tickSpacing > MAX_TICK_SPACING
  )
    throw new Error(
      `The tick spacing is a whole number from 1 to ${MAX_TICK_SPACING}`
    );
  const exactSqrtPrice = startingSqrtPrice(startingMarketCap);
  const exactTick = tickAtSqrtPrice(exactSqrtPrice);
  const below = Math.floor(exactTick / tickSpacing) * tickSpacing;
  const above = below + tickSpacing;
  const floorTick = exactTick - below <= above - exactTick ? below : above;
  return {
    startingMarketCap,
    exactTick,
    ...dlmmRangeTemplate(floorTick, tickSpacing),
  };
}

/**
 * The part of a template that follows from the floor tick and the tick
 * spacing alone: everything but the market cap asked for and the tick its
 * exact price is in. A pool keeps the template it was created with, which
 * its DLMM Pro record keeps as these two numbers (`["dlmm_pool", mint]`:
 * `floorTick`, `tickSpacing`), so this is how a launched token's numbers
 * are worked out, whatever today's settings say.
 */
export type DlmmRangeTemplate = Omit<
  DlmmLaunchTemplate,
  "startingMarketCap" | "exactTick"
>;

/**
 * The range template of a pool whose floor is `floorTick` and whose tick
 * spacing is `tickSpacing` (see `dlmmLaunchTemplate` for each number).
 * Throws for a floor that isn't a tick the pool can use, and as
 * `dlmmLaunchTemplate` does.
 */
export function dlmmRangeTemplate(
  floorTick: number,
  tickSpacing: number
): DlmmRangeTemplate {
  if (
    !Number.isInteger(tickSpacing) ||
    tickSpacing < 1 ||
    tickSpacing > MAX_TICK_SPACING
  )
    throw new Error(
      `The tick spacing is a whole number from 1 to ${MAX_TICK_SPACING}`
    );
  if (!isUsableTick(floorTick, tickSpacing))
    throw new Error("The floor isn't a tick a pool of this spacing can use");
  const topTick = topUsableTick(tickSpacing);
  if (floorTick >= topTick)
    throw new Error("The starting price is at the top of DLMM Pro's grid");
  const floorSqrtPrice = sqrtPriceAtTick(floorTick);
  const topSqrtPrice = sqrtPriceAtTick(topTick);
  const step = benchFeeStep(floorSqrtPrice);
  if (step === null)
    throw new Error("The starting market cap is at or above the fee's floor");
  const launchLiquidity = dlmmTokensLiquidity(
    { floorSqrtPrice, topSqrtPrice },
    TOTAL_SUPPLY
  );
  if (launchLiquidity <= 0n)
    throw new Error("The supply makes no liquidity at this price");
  return {
    tickSpacing,
    floorTick,
    topTick,
    floorSqrtPrice,
    topSqrtPrice,
    snappedStartingMarketCap: marketCapAt(floorSqrtPrice),
    targetIncreaseBps: (topSqrtPrice * MAX_BASIS_POINT) / floorSqrtPrice,
    feeSqrtPriceStepBps: step,
    launchLiquidity,
    floorTickArrayIndex: tickArrayIndexOf(floorTick, tickSpacing),
    topTickArrayIndex: tickArrayIndexOf(topTick, tickSpacing),
  };
}

/**
 * The liquidity `tokens` base units make from the floor to the top, tokens
 * only: `floor(tokens * floor * top / (top - floor)) / 2^64`, rounded down
 * again (the SDK's getLiquidityFromAmounts for a range above the price,
 * which is what DLMM Pro deposits for them). The whole supply's is the
 * template's `launchLiquidity`; the launch's guard's is what the pool holds
 * between a launch's two steps.
 */
export function dlmmTokensLiquidity(
  range: Pick<DlmmRangeTemplate, "floorSqrtPrice" | "topSqrtPrice">,
  tokens: bigint
): bigint {
  return (
    ((tokens * range.floorSqrtPrice * range.topSqrtPrice) /
      (range.topSqrtPrice - range.floorSqrtPrice)) >>
    64n
  );
}

/**
 * Whether `liquidity` is what a launch can have left in the position, from
 * the floor to the top: what the whole supply makes at the most (the
 * template's `launchLiquidity`), and what the supply less the launch's guard
 * makes at the least. The first step puts the guard into the pool
 * (the program's LAUNCH_GUARD_TOKENS); the second takes it out and puts in
 * whatever the vault then holds. That is the supply less the base unit the
 * guard's way in and out can leave in the pool (one unit of liquidity less
 * in 3 of the SDK's 25 templates, none in today's), and less what a
 * stranger bought of the guard between the two steps, which can be nearly
 * all of it. A launch from before the guard put in the whole supply.
 */
export function isDlmmLaunchLiquidity(
  template: Pick<
    DlmmRangeTemplate,
    "floorSqrtPrice" | "topSqrtPrice" | "launchLiquidity"
  >,
  liquidity: bigint
): boolean {
  return (
    liquidity <= template.launchLiquidity &&
    liquidity >=
      dlmmTokensLiquidity(template, TOTAL_SUPPLY - LAUNCH_GUARD_TOKENS)
  );
}

/**
 * The pool's sqrt price right after the trusted sale's buy of
 * `presaleLamports` at launch, the opening price:
 * `floor + S * 2^64 / liquidity`, rounded down, with `S` the presale after
 * the pool's fee (1.5% of it, rounded up: the buy starts on the floor, so
 * all of it pays the top fee).
 */
export function dlmmOpeningSqrtPrice(
  template: Pick<DlmmRangeTemplate, "floorSqrtPrice" | "launchLiquidity">,
  presaleLamports: bigint
): bigint {
  const net = presaleLamports - presaleFee(presaleLamports);
  return template.floorSqrtPrice + (net << 64n) / template.launchLiquidity;
}

/**
 * The tokens (base units) a trusted sale of `presaleLamports` buys at
 * launch: `liquidity * 2^64 * (opening - floor) / (floor * opening)`,
 * rounded down. It is exactly what quote.ts quotes for that buy on a pool
 * that holds `launchLiquidity` on its floor: the template's for a sale
 * that hasn't launched, the position's own for one that has.
 */
export function dlmmPresaleTokens(
  template: Pick<DlmmRangeTemplate, "floorSqrtPrice" | "launchLiquidity">,
  presaleLamports: bigint
): bigint {
  const floor = template.floorSqrtPrice;
  const opening = dlmmOpeningSqrtPrice(template, presaleLamports);
  return (
    ((template.launchLiquidity << 64n) * (opening - floor)) / (floor * opening)
  );
}
