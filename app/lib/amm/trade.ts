/**
 * What a trade on a Bench token's pool fills for, on whichever AMM the pool
 * is on: the fee, the quote of a buy and of a sale, the most that can be
 * sold, and the pool's depth. Whatever sizes or quotes a trade asks here
 * (app/lib/trade/plan.ts, amounts.ts and protection.ts, and
 * app/lib/market/numbers.ts), and each function hands the pool to its AMM's
 * own code.
 *
 * Every pool is DAMM v2's today, so each function below is DAMM v2's
 * (app/lib/trade/quote.ts), with nothing added and nothing taken away. A
 * second AMM's pool joins `TradePool` as a type that says which AMM it is
 * (a field `amm`, which `DammPool` doesn't have), and each function then
 * picks by that. A quote is the same thing on either: `TradeQuote`.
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
import {
  feeNumerator,
  maxSellTokens,
  quoteBuy,
  quoteSell,
  type TradeQuote,
} from "../trade/quote";

export type { TradeQuote };

/** A Bench token's pool as its AMM's own decoder gives it: DAMM v2's for now. */
export type TradePool = DammPool;

/**
 * The fee the pool charges at its current price, over 10^9
 * (app/lib/trade/quote.ts: FEE_DENOMINATOR). Throws for a pool whose fee
 * Bench doesn't quote: one that isn't set up the way Bench's launch sets a
 * pool up.
 */
export function feeNumeratorOn(pool: TradePool): bigint {
  return feeNumerator(pool);
}

/**
 * A buy of `lamportsIn`, or null if there is nothing to quote. Throws as
 * `feeNumeratorOn` does.
 */
export function quoteBuyOn(
  pool: TradePool,
  lamportsIn: bigint
): TradeQuote | null {
  return quoteBuy(pool, lamportsIn);
}

/**
 * A sale of `tokensIn` base units, or null if there is nothing to quote.
 * Throws as `feeNumeratorOn` does.
 */
export function quoteSellOn(
  pool: TradePool,
  tokensIn: bigint
): TradeQuote | null {
  return quoteSell(pool, tokensIn);
}

/**
 * The most tokens one sale can be filled for, in base units: the largest
 * amount `quoteSellOn` quotes, and 0 where nothing can be sold for anything.
 * Throws as `feeNumeratorOn` does.
 */
export function maxSellTokensOn(pool: TradePool): bigint {
  return maxSellTokens(pool);
}

/**
 * The pool's depth, in lamports: the SOL a trade moves the price against at
 * the pool's current price, rounded down. A trade of S lamports moves the
 * price by about 2·S / depth, which is what makes a trade worth wrapping
 * for a bot (app/lib/trade/protection.ts: sandwichSize).
 *
 * On DAMM v2's curve that is the pool's virtual SOL, `liquidity × √P /
 * 2^128`. DAMM v2's own files have no function for it (it was a line of
 * `sandwichSize`), so the line is here.
 */
export function depthOn(pool: TradePool): bigint {
  return (pool.liquidity * pool.sqrtPrice) >> 128n;
}
