/**
 * What a quote of a trade is, and the least a trade may bring: a page shows
 * a member the quote before they sign, and the trade's minimum is taken
 * from it (docs/creator-withdrawal-model.md, Fees: Slippage). DLMM Pro's
 * own quotes are app/lib/dlmm/quote.ts; app/lib/amm/trade.ts hands a pool
 * to them.
 *
 * Pure arithmetic on bigints. No server-only code and no Node API: it runs
 * in a browser.
 */

/** A fee is written as parts in 10^9: 15,000,000 is 1.5%. */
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
 * The least a trade may bring before the program refuses it: `amountOut`
 * less the slippage, rounded up. It goes into the trade as the swap's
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
