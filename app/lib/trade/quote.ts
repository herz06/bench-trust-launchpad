/**
 * What a trade on a Bench token's pool fills for, worked out from the pool
 * account exactly as Meteora's DAMM v2 fills it (`swap2`, "exact in"): what
 * the trader receives, the fee, and the price afterwards. A page shows a
 * member the quote before they sign, and the trade's minimum is taken from
 * it (docs/creator-withdrawal-model.md, Fees: Slippage), so every rounding
 * here is the program's.
 *
 * A Bench pool is one range of the token against wrapped SOL, from the
 * template's starting price to DAMM v2's maximum, with the market-cap fee
 * schedule and its fees in SOL only (docs/damm-v2.md, docs/fee-schedule.md):
 * - The fee is the schedule's at the price before the trade, on the whole
 *   trade, however many of the schedule's steps the trade crosses.
 * - A buy pays it from the SOL going in: the fee comes off, rounded up, and
 *   the rest buys tokens. A sale pays it from the SOL coming out, rounded up.
 * - The price moves along a constant-product curve with the pool's
 *   liquidity, each step rounded against the trader.
 *
 * It is held against the program, not against its own formulas: the Rust
 * test anchor/programs/bench/tests/quote_vectors.rs trades on real pools in
 * LiteSVM and records every pool account with what the program then did, and
 * quote.test.ts must get the same for each. The formulas are those of
 * Meteora's SDK (cp-amm-sdk 1.5.1, `getSwapResultFromExactInput` and what it
 * calls), which the app doesn't import: it needs web3.js v1.
 *
 * Not in here: DAMM v2's dynamic (volatility) fee. No Bench pool has one,
 * and a pool that were given one is refused like any pool whose fee
 * schedule or fee mode isn't Bench's (see `feeNumerator`): it would fill
 * for less than is worked out here.
 *
 * Pure arithmetic on bigints. No server-only code and no Node API: it runs
 * in a browser.
 */
import type { DammPool } from "../damm-pool";

/** DAMM v2 writes a fee as parts in 10^9: 15,000,000 is 1.5%. */
export const FEE_DENOMINATOR = 1_000_000_000n;

/**
 * How much worse than quoted a trade may fill, in basis points: the
 * member's own setting (slippage-setting.ts), from 0.1% to 25%
 * (docs/creator-withdrawal-model.md, Fees: Slippage).
 */
export const MIN_SLIPPAGE_BPS = 10n;
export const MAX_SLIPPAGE_BPS = 2_500n;
/**
 * The slippage of a member who hasn't set one: 2.5%, the fixed rule of
 * 2026-11-11. [DECIDE] in the docs: the user chooses the default later.
 */
export const DEFAULT_SLIPPAGE_BPS = 250n;
/** What the trade box offers with one press: 0.5%, 1%, 2.5%, 5% and 10%. */
export const SLIPPAGE_PRESETS_BPS: readonly bigint[] = [
  50n,
  100n,
  250n,
  500n,
  1_000n,
];

const BASIS_POINTS = 10_000n;
/** The most a token account holds, so the most a trade can pay or bring. */
const U64_MAX = (1n << 64n) - 1n;

/** What Bench's `launch` gives every pool, in DAMM v2's codes. */
const FEE_MODE_MARKET_CAP_LINEAR = 3;
const FEE_SCHEDULER_EXPIRATION = 0xffff_ffff;
const COLLECT_FEE_ONLY_SOL = 1;
/** DAMM v2's status of a pool that takes trades; Meteora can disable one. */
export const POOL_ENABLED = 0;

export type TradeQuote = {
  side: "buy" | "sell";
  /** What goes in: lamports for a buy, the token's base units for a sell. */
  amountIn: bigint;
  /** What the trader receives: base units for a buy, lamports for a sell. After the fee. */
  amountOut: bigint;
  /** The whole trading fee of this trade, in lamports. */
  feeLamports: bigint;
  /** The fee the pool charges for this trade, over FEE_DENOMINATOR. */
  feeNumerator: bigint;
  /** The pool's price after the trade: sqrt(lamports per base unit) in Q64.64. */
  nextSqrtPrice: bigint;
};

/** `a / b` rounded up, for `a` of 0 or more and a positive `b`. */
function divideUp(a: bigint, b: bigint): bigint {
  return (a + b - 1n) / b;
}

/**
 * The fee the pool charges at its current price, over FEE_DENOMINATOR: the
 * market-cap schedule of docs/fee-schedule.md. At or below the price the
 * schedule started at, it is the cliff fee. Above, it falls by
 * `reductionFactor` for every `sqrtPriceStepBps` basis points the sqrt price
 * has risen, counted in whole basis points and then in whole steps (both
 * rounded down), `numberOfPeriod` steps at most.
 *
 * It takes no clock. DAMM v2 also charges the last step's fee, for good, once
 * `schedulerExpirationDuration` has passed since the pool's activation. A
 * Bench pool is activated at its launch and its schedule runs for 2^32 - 1
 * seconds, about 136 years: the Rust test holds the program to exactly that.
 *
 * Throws for a pool that isn't Bench's in what its fee depends on: another
 * fee mode than the linear market-cap schedule, a schedule that ends sooner,
 * fees in anything but SOL, or a dynamic fee on top. A quote for such a
 * pool would be wrong without saying so.
 */
export function feeNumerator(pool: DammPool): bigint {
  const { fee } = pool;
  if (
    fee.baseFeeMode !== FEE_MODE_MARKET_CAP_LINEAR ||
    fee.schedulerExpirationDuration !== FEE_SCHEDULER_EXPIRATION ||
    pool.collectFeeMode !== COLLECT_FEE_ONLY_SOL ||
    pool.dynamicFee
  )
    throw new Error("Not a Bench pool: it charges its fee another way");
  if (pool.sqrtPrice <= pool.initSqrtPrice) return fee.cliffFeeNumerator;
  const risenBps =
    ((pool.sqrtPrice - pool.initSqrtPrice) * BASIS_POINTS) / pool.initSqrtPrice;
  const steps = risenBps / BigInt(fee.sqrtPriceStepBps);
  const most = BigInt(fee.numberOfPeriod);
  return (
    fee.cliffFeeNumerator - (steps > most ? most : steps) * fee.reductionFactor
  );
}

/**
 * Whether the pool takes a trade of `amountIn` at all: an enabled pool with
 * liquidity, and an amount a token account can hold that isn't zero.
 */
function takes(pool: DammPool, amountIn: bigint): boolean {
  return (
    pool.poolStatus === POOL_ENABLED &&
    pool.liquidity > 0n &&
    amountIn > 0n &&
    amountIn <= U64_MAX
  );
}

/**
 * A buy of `lamportsIn`, or null if there is nothing to quote. The program
 * refuses an amount of zero, a buy that would take the price past the
 * range's maximum, and any trade on a pool Meteora has disabled. It does
 * fill a buy that brings no tokens (one too small for a base unit, or whose
 * fee leaves nothing): the buyer pays and receives nothing, so that is null
 * here too.
 *
 * The fee comes off what is paid, rounded up. What is left moves the sqrt
 * price up by `left * 2^128 / liquidity`, rounded down, and brings
 * `liquidity * (next - price) / (price * next)` base units, rounded down.
 */
export function quoteBuy(
  pool: DammPool,
  lamportsIn: bigint
): TradeQuote | null {
  const numerator = feeNumerator(pool);
  if (!takes(pool, lamportsIn)) return null;
  const feeLamports = divideUp(lamportsIn * numerator, FEE_DENOMINATOR);
  const nextSqrtPrice =
    pool.sqrtPrice + ((lamportsIn - feeLamports) << 128n) / pool.liquidity;
  if (nextSqrtPrice > pool.sqrtMaxPrice) return null;
  const amountOut =
    (pool.liquidity * (nextSqrtPrice - pool.sqrtPrice)) /
    (pool.sqrtPrice * nextSqrtPrice);
  if (amountOut === 0n || amountOut > U64_MAX) return null;
  return {
    side: "buy",
    amountIn: lamportsIn,
    amountOut,
    feeLamports,
    feeNumerator: numerator,
    nextSqrtPrice,
  };
}

/**
 * A sale of `tokensIn`, or null if there is nothing to quote. The program
 * refuses an amount of zero, more tokens than the pool can pay for (the
 * price would fall below the range's minimum), and any trade on a pool
 * Meteora has disabled. It does fill a sale that brings no SOL (tokens worth
 * less than a lamport, or a lamport that is all fee): the seller's tokens
 * are taken for nothing, so that is null here too.
 *
 * The sqrt price falls to `liquidity * price / (liquidity + tokens * price)`,
 * rounded up. The pool pays `liquidity * (price - next) / 2^128` lamports,
 * rounded down, and the fee comes off that, rounded up.
 */
export function quoteSell(pool: DammPool, tokensIn: bigint): TradeQuote | null {
  const numerator = feeNumerator(pool);
  if (!takes(pool, tokensIn)) return null;
  const nextSqrtPrice = divideUp(
    pool.liquidity * pool.sqrtPrice,
    pool.liquidity + tokensIn * pool.sqrtPrice
  );
  if (nextSqrtPrice < pool.sqrtMinPrice) return null;
  const paid = (pool.liquidity * (pool.sqrtPrice - nextSqrtPrice)) >> 128n;
  if (paid > U64_MAX) return null;
  const feeLamports = divideUp(paid * numerator, FEE_DENOMINATOR);
  const amountOut = paid - feeLamports;
  if (amountOut === 0n) return null;
  return {
    side: "sell",
    amountIn: tokensIn,
    amountOut,
    feeLamports,
    feeNumerator: numerator,
    nextSqrtPrice,
  };
}

/**
 * The most tokens one sale can be filled for, in base units: the largest
 * amount `quoteSell` quotes. It takes the price to the pool's minimum, or as
 * close above it as a sale can end. 0 where nothing can be sold for
 * anything: at the minimum (right after a pull), up to a few lamports' worth
 * of buying above it, and in a disabled pool.
 *
 * A sale is refused if its price, rounded up, would be below the minimum. So
 * the most is the largest `tokens` with
 * `liquidity * price / (liquidity + tokens * price) > minimum - 1`: the
 * largest below `liquidity * (price - minimum + 1) / (price * (minimum - 1))`.
 */
export function maxSellTokens(pool: DammPool): bigint {
  const { liquidity, sqrtPrice: price } = pool;
  if (liquidity <= 0n || price <= 0n) return 0n;
  // The lowest price a sale may end at: the range's minimum, or the price
  // below which what the pool pays would no longer fit a u64, if that were
  // ever higher.
  const payable = price - (((U64_MAX + 1n) << 128n) - 1n) / liquidity;
  const lowest = pool.sqrtMinPrice > payable ? pool.sqrtMinPrice : payable;
  const reach =
    lowest <= 1n
      ? U64_MAX
      : (liquidity * (price - lowest + 1n) - 1n) / (price * (lowest - 1n));
  const most = reach > U64_MAX ? U64_MAX : reach;
  // Nothing, if even that sale would bring nothing.
  return quoteSell(pool, most) === null ? 0n : most;
}

/**
 * What `liquidity` holds at the pool's price, as DAMM v2 pays out its
 * removal (`remove_all_liquidity`): base units of the token, for the range
 * above the price, and lamports, for the range below it, both rounded down.
 */
export function liquidityAmounts(
  pool: Pick<DammPool, "sqrtPrice" | "sqrtMinPrice" | "sqrtMaxPrice">,
  liquidity: bigint
): { tokens: bigint; lamports: bigint } {
  if (liquidity <= 0n) return { tokens: 0n, lamports: 0n };
  return {
    tokens:
      (liquidity * (pool.sqrtMaxPrice - pool.sqrtPrice)) /
      (pool.sqrtPrice * pool.sqrtMaxPrice),
    lamports: (liquidity * (pool.sqrtPrice - pool.sqrtMinPrice)) >> 128n,
  };
}

/** What the pull's price drop does: a sale that stops at the pool's minimum price. */
export type DropQuote = {
  /** The tokens it takes: all that was offered, or only what reaching the minimum needs. */
  tokensSold: bigint;
  /** The lamports it brings, after the fee. */
  amountOut: bigint;
  /** The trading fee, in lamports. */
  feeLamports: bigint;
  /** The fee the pool charges for it, over FEE_DENOMINATOR. */
  feeNumerator: bigint;
  /** The pool's price after it. */
  nextSqrtPrice: bigint;
  /** It ends exactly at the pool's minimum price (where the pull restarts). */
  reachesMinimum: boolean;
};

/**
 * A sale of up to `tokensOffered` that stops at the pool's minimum price,
 * as DAMM v2's `swap2` fills it in its PartialFill mode: the price drop of
 * the owner's pull (the program's `sell_down`; docs/creator-withdrawal-
 * model.md, Pull and restart 3). Null where nothing is sold: nothing
 * offered, a pool already at its minimum (the program skips the drop), no
 * liquidity, or a pool Meteora has disabled.
 *
 * Reaching the minimum takes `liquidity * (price - minimum) / (minimum *
 * price)` base units, rounded up. An offer of at least that sells exactly
 * that and lands on the minimum; a smaller one sells all of it and moves
 * the price as `quoteSell` does. The pool pays `liquidity * (price - next)
 * / 2^128` lamports, rounded down, and the fee comes off that, rounded up,
 * at the schedule's fee for the price before the sale. Unlike a member's
 * sale, a drop that brings no SOL still sells: the program asks for no
 * minimum.
 *
 * The pull calls it once Bench's unlocked liquidity is out of the pool, so
 * the pool given here is the one that is left: its `liquidity` is the
 * anchor's and any outsiders' (app/lib/market/numbers.ts:
 * trustedWithLamports).
 */
export function quoteSellDown(
  pool: DammPool,
  tokensOffered: bigint
): DropQuote | null {
  const numerator = feeNumerator(pool);
  if (!takes(pool, tokensOffered) || pool.sqrtPrice <= pool.sqrtMinPrice)
    return null;
  const { liquidity, sqrtPrice: price, sqrtMinPrice: minimum } = pool;
  const toMinimum = divideUp(liquidity * (price - minimum), minimum * price);
  const reachesMinimum = tokensOffered >= toMinimum;
  const nextSqrtPrice = reachesMinimum
    ? minimum
    : divideUp(liquidity * price, liquidity + tokensOffered * price);
  const paid = (liquidity * (price - nextSqrtPrice)) >> 128n;
  const feeLamports = divideUp(paid * numerator, FEE_DENOMINATOR);
  return {
    tokensSold: reachesMinimum ? toMinimum : tokensOffered,
    amountOut: paid - feeLamports,
    feeLamports,
    feeNumerator: numerator,
    nextSqrtPrice,
    reachesMinimum,
  };
}

/**
 * The least a trade may bring before the program refuses it: `amountOut`
 * less the slippage, rounded up. It goes into the trade as `swap2`'s
 * minimum, which the program holds against what the trader receives after
 * the fee. The slippage is the member's, from 0.1% to 25%, and 2.5% where
 * none is given: any other isn't a trade Bench makes
 * (docs/creator-withdrawal-model.md, Fees: Slippage).
 *
 * Rounded up, so the rule holds to the unit: a fill more than 2.5% worse
 * than quoted is refused at 2.5%, however small the amount (97 for a quote
 * of 100 is 3% worse, and the minimum is 98). And a trade that is quoted to
 * bring anything is never filled for nothing: the minimum of 1 is 1, where
 * the program would otherwise take a trader's lamport or tokens and give
 * nothing back.
 */
export function minimumOut(
  amountOut: bigint,
  slippageBps: bigint = DEFAULT_SLIPPAGE_BPS
): bigint {
  if (amountOut < 0n) throw new RangeError("An amount can't be negative");
  if (slippageBps < MIN_SLIPPAGE_BPS || slippageBps > MAX_SLIPPAGE_BPS)
    throw new RangeError("The slippage is between 0.1% and 25%");
  return divideUp(amountOut * (BASIS_POINTS - slippageBps), BASIS_POINTS);
}
