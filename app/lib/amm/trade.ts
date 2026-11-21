/**
 * What a trade on a Bench token's pool fills for, on whichever AMM the pool
 * is on: the fee, the quote of a buy and of a sale, the most that can be
 * sold, the most that can be bought, and the pool's depth. Whatever sizes
 * or quotes a trade asks here (app/lib/trade/plan.ts, amounts.ts and
 * protection.ts, and app/lib/market/numbers.ts), and each function hands
 * the pool to its AMM's own code: DAMM v2's (app/lib/trade/quote.ts), with
 * nothing added and nothing taken away, or DLMM Pro's
 * (app/lib/dlmm/quote.ts).
 *
 * A pool says which AMM it is on by its type: DLMM Pro's carries a field
 * `amm`, which DAMM v2's doesn't have. A quote is the same thing on either:
 * `TradeQuote`.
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
import type { DammPool } from "../damm-pool";
import type { DlmmBenchPool } from "../dlmm/pool";
import {
  buyLimitSqrtPrice,
  feeNumerator as dlmmFeeNumerator,
  largestBuyLamports,
  maxSellTokens as dlmmMaxSellTokens,
  quoteBuy as dlmmQuoteBuy,
  quoteSell as dlmmQuoteSell,
} from "../dlmm/quote";
import {
  feeNumerator,
  maxSellTokens,
  quoteBuy,
  quoteSell,
  type TradeQuote,
} from "../trade/quote";

export type { TradeQuote };

/**
 * A Bench token's pool as its AMM's own reader gives it: DAMM v2's as it
 * decodes (app/lib/damm-pool.ts), or DLMM Pro's once it reads as a Bench
 * pool (app/lib/dlmm/pool.ts: benchPoolOf).
 */
export type TradePool = DammPool | DlmmBenchPool;

/** Whether the pool is on DLMM Pro: only its type has `amm`. */
export function isDlmmPool(pool: TradePool): pool is DlmmBenchPool {
  return "amm" in pool && pool.amm === "dlmm";
}

/**
 * The fee the pool charges at its current price, over 10^9 (both AMMs
 * write a fee so). Throws for a DAMM v2 pool whose fee Bench doesn't
 * quote: one that isn't set up the way Bench's launch sets a pool up. A
 * DLMM Pro pool reads as a Bench pool only with Bench's fee.
 */
export function feeNumeratorOn(pool: TradePool): bigint {
  return isDlmmPool(pool) ? dlmmFeeNumerator(pool) : feeNumerator(pool);
}

/**
 * A buy of `lamportsIn`, or null if there is nothing to quote. Throws as
 * `feeNumeratorOn` does.
 *
 * On DLMM Pro also null for a buy that would end at the price of the
 * tick below the top of the range or above it (app/lib/dlmm/quote.ts:
 * buyLimitSqrtPrice): Bench offers no such buy, so that the box is never
 * the one that opens a pool to everyone. `maxBuyOn` is the largest it
 * offers.
 */
export function quoteBuyOn(
  pool: TradePool,
  lamportsIn: bigint
): TradeQuote | null {
  if (!isDlmmPool(pool)) return quoteBuy(pool, lamportsIn);
  const quote = dlmmQuoteBuy(pool, lamportsIn);
  return quote && quote.nextSqrtPrice < buyLimitSqrtPrice(pool) ? quote : null;
}

/**
 * A sale of `tokensIn` base units, or null if there is nothing to quote.
 * Throws as `feeNumeratorOn` does.
 */
export function quoteSellOn(
  pool: TradePool,
  tokensIn: bigint
): TradeQuote | null {
  return isDlmmPool(pool)
    ? dlmmQuoteSell(pool, tokensIn)
    : quoteSell(pool, tokensIn);
}

/**
 * The most tokens one sale can be filled for, in base units: the largest
 * amount `quoteSellOn` quotes, and 0 where nothing can be sold for anything.
 * Throws as `feeNumeratorOn` does.
 */
export function maxSellTokensOn(pool: TradePool): bigint {
  return isDlmmPool(pool) ? dlmmMaxSellTokens(pool) : maxSellTokens(pool);
}

/**
 * The largest buy the pool fills on Bench, in lamports, or null where the
 * pool sets no such limit.
 *
 * - DAMM v2: null. Its range has no top a buy could reach: the pool's
 *   price can rise as far as SOL is paid in.
 * - DLMM Pro: the largest buy that ends below the tick under the top
 *   (app/lib/dlmm/quote.ts: largestBuyLamports), and 0 where nobody can
 *   buy at all: the pool has no tokens left to sell. A buy above it is
 *   refused before anything is signed (app/lib/trade/refusal.ts), and Max
 *   never offers more (app/lib/trade/plan.ts).
 */
export function maxBuyOn(pool: TradePool): bigint | null {
  return isDlmmPool(pool) ? largestBuyLamports(pool) : null;
}

/**
 * The pool's depth, in lamports: the SOL a trade moves the price against at
 * the pool's current price, rounded down. A trade of S lamports moves the
 * price by about 2·S / depth, which is what makes a trade worth wrapping
 * for a bot (app/lib/trade/protection.ts: sandwichSize).
 *
 * On either AMM's curve that is the pool's virtual SOL at its price,
 * liquidity × √P, scaled as each AMM scales its liquidity:
 * - DAMM v2: `liquidity × √P / 2^128`. DAMM v2's own files have no
 *   function for it (it was a line of `sandwichSize`), so the line is here.
 * - DLMM Pro: `liquidity × √P / 2^64`, with the range's liquidity, which is
 *   what a buy meets there. Not what the pool counts as active at its
 *   price: that is nothing in a pool sold exactly back onto its floor, and
 *   a depth of nothing would send every buy from there privately.
 */
export function depthOn(pool: TradePool): bigint {
  return isDlmmPool(pool)
    ? (pool.liquidity * pool.sqrtPrice) >> 64n
    : (pool.liquidity * pool.sqrtPrice) >> 128n;
}
