/**
 * What a trade on a Bench token's pool fills for: the fee, the quote of a
 * buy and of a sale, the most that can be sold, the most that can be
 * bought, and the pool's depth. Whatever sizes or quotes a trade asks here
 * (app/lib/trade/plan.ts, amounts.ts and protection.ts, and
 * app/lib/market/numbers.ts), and each function hands the pool to DLMM
 * Pro's own code (app/lib/dlmm/quote.ts). A quote is `TradeQuote`.
 *
 * Pure arithmetic on bigints: it runs in a browser, and on the server for
 * the market's numbers. Nothing that builds or words a trade is in here
 * (trade-instructions.ts, trade-errors.ts). A page that only writes an
 * amount of money loads this file (app/lib/money.ts imports
 * app/lib/trade/amounts.ts, which imports this), and must not load a swap's
 * builder with it. And the words can't be here at all:
 * app/lib/trade/errors.ts imports refusal.ts, which imports money.ts, so
 * the imports would run in a circle.
 */
import type { DlmmBenchPool } from "../dlmm/pool";
import {
  buyLimitSqrtPrice,
  feeNumerator,
  largestBuyLamports,
  maxSellTokens,
  quoteBuy,
  quoteSell,
} from "../dlmm/quote";
import type { TradeQuote } from "../trade/quote";

export type { TradeQuote };

/**
 * A Bench token's pool, once it reads as a Bench pool
 * (app/lib/dlmm/pool.ts: benchPoolOf).
 */
export type TradePool = DlmmBenchPool;

/**
 * The fee the pool charges at its current price, over 10^9. A pool reads
 * as a Bench pool only with Bench's fee.
 */
export function feeNumeratorOn(pool: TradePool): bigint {
  return feeNumerator(pool);
}

/**
 * A buy of `lamportsIn`, or null if there is nothing to quote.
 *
 * Also null for a buy that would end at the price of the tick below the
 * top of the range or above it (app/lib/dlmm/quote.ts: buyLimitSqrtPrice):
 * Bench offers no such buy, so that the box is never the one that opens a
 * pool to everyone. `maxBuyOn` is the largest it offers.
 */
export function quoteBuyOn(
  pool: TradePool,
  lamportsIn: bigint
): TradeQuote | null {
  const quote = quoteBuy(pool, lamportsIn);
  return quote && quote.nextSqrtPrice < buyLimitSqrtPrice(pool) ? quote : null;
}

/** A sale of `tokensIn` base units, or null if there is nothing to quote. */
export function quoteSellOn(
  pool: TradePool,
  tokensIn: bigint
): TradeQuote | null {
  return quoteSell(pool, tokensIn);
}

/**
 * The most tokens one sale can be filled for, in base units: the largest
 * amount `quoteSellOn` quotes, and 0 where nothing can be sold for anything.
 */
export function maxSellTokensOn(pool: TradePool): bigint {
  return maxSellTokens(pool);
}

/**
 * The largest buy the pool fills on Bench, in lamports: the largest buy
 * that ends below the tick under the top (app/lib/dlmm/quote.ts:
 * largestBuyLamports), and 0 where nobody can buy at all: the pool has no
 * tokens left to sell. A buy above it is refused before anything is signed
 * (app/lib/trade/refusal.ts), and Max never offers more
 * (app/lib/trade/plan.ts).
 */
export function maxBuyOn(pool: TradePool): bigint {
  return largestBuyLamports(pool);
}

/**
 * The pool's depth, in lamports: the SOL a trade moves the price against at
 * the pool's current price, rounded down. A trade of S lamports moves the
 * price by about 2·S / depth, which is what makes a trade worth wrapping
 * for a bot (app/lib/trade/protection.ts: sandwichSize).
 *
 * That is the pool's virtual SOL at its price, `liquidity × √P / 2^64`,
 * with the range's liquidity, which is what a buy meets there. Not what
 * the pool counts as active at its price: that is nothing in a pool sold
 * exactly back onto its floor, and a depth of nothing would send every buy
 * from there privately.
 */
export function depthOn(pool: TradePool): bigint {
  return (pool.liquidity * pool.sqrtPrice) >> 64n;
}
