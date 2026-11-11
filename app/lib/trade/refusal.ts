import { formatTokens } from "./amounts";
import type { TradeQuote } from "./quote";

/**
 * Why the trade box won't send a trade, worked out before anything is
 * built or signed: one function, so the button and the note beside it can't
 * disagree (app/components/site/trade-box.tsx). What it lets through is
 * still simulated before the member signs, and the program has the last
 * word.
 */

export type TradeRefusalCode =
  | "own_token"
  | "no_amount"
  | "nothing_held"
  | "nobody_can_sell"
  | "more_than_held"
  | "more_than_the_pool_pays"
  | "too_small"
  | "not_enough_sol";

export type TradeRefusal = { code: TradeRefusalCode; message: string };

export type TradeAttempt = {
  side: "buy" | "sell";
  /** The token is the member's own. */
  ownToken: boolean;
  /**
   * What the member typed came to: lamports to pay for a buy, base units to
   * sell for a sale. Null if nothing was typed, or what was typed is no
   * amount.
   */
  amountIn: bigint | null;
  /** The quote for `amountIn` (quote.ts); null if there is none. */
  quote: TradeQuote | null;
  /** The most tokens one sale can be filled for (quote.ts: maxSellTokens). */
  maxSell: bigint;
  /** The member's tokens, in base units. */
  holding: bigint;
  /** The SOL in the member's wallet, in lamports. */
  walletLamports: bigint;
  /**
   * What the trade needs in the wallet besides what it trades with, and how
   * much of that comes back with the trade (instructions.ts: tradeCosts).
   */
  costs: { needed: bigint; returned: bigint };
  /** How the box writes an amount of SOL: in dollars with a rate, in SOL without. */
  money(lamports: bigint): string;
};

/**
 * The first reason not to send `attempt`, or null if there is none.
 *
 * - **The token's own owner doesn't trade it.** An owner must never hold
 *   tokens they could sell: their income is the token's fees and what a
 *   pull pays (docs/creator-withdrawal-model.md, Rule). The program can't
 *   tell an owner's wallet from another, so the page refuses.
 * - **A sale the pool can't pay for.** At its lowest price a pool holds no
 *   SOL: nobody can sell until someone has bought. Above it a sale is filled
 *   whole or not at all, up to what the pool can pay.
 * - **Not enough SOL.** A buy needs what it pays, the network fee and the
 *   rent of the accounts it creates, part of which comes back with the
 *   trade; a sale needs the fee and the rent it gets back.
 */
export function tradeRefusal(attempt: TradeAttempt): TradeRefusal | null {
  const { side, amountIn, quote, holding, maxSell, costs, money } = attempt;
  if (attempt.ownToken)
    return {
      code: "own_token",
      message:
        "You can't trade your own token. What it earns you is its fees, and what a pull pays.",
    };

  if (side === "sell") {
    if (holding === 0n)
      return { code: "nothing_held", message: "You don't hold this token." };
    if (maxSell === 0n)
      return {
        code: "nobody_can_sell",
        message:
          "Nobody can sell this token right now. At its lowest price the pool holds no SOL to pay a seller with: that changes with the next buy.",
      };
  }
  if (amountIn === null || amountIn === 0n)
    return { code: "no_amount", message: "Enter an amount." };

  if (side === "sell") {
    if (amountIn > holding)
      return {
        code: "more_than_held",
        message: `You hold ${formatTokens(holding)} tokens.`,
      };
    if (amountIn > maxSell)
      return {
        code: "more_than_the_pool_pays",
        message: `The pool can pay for ${formatTokens(maxSell)} tokens at the most right now.`,
      };
  }
  if (quote === null)
    return {
      code: "too_small",
      message: "This amount is too small to trade.",
    };

  const needed = side === "buy" ? amountIn + costs.needed : costs.needed;
  if (attempt.walletLamports < needed) {
    const back =
      costs.returned > 0n
        ? ` ${money(costs.returned)} of it comes back with the trade.`
        : "";
    return {
      code: "not_enough_sol",
      message:
        side === "buy"
          ? `Not enough SOL. This buy needs ${money(needed)} in your wallet, and you have ${money(attempt.walletLamports)}.${back}`
          : `Not enough SOL for the network fee. This sale needs ${money(needed)} in your wallet, and you have ${money(attempt.walletLamports)}.${back}`,
    };
  }
  return null;
}
