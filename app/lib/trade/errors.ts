import {
  DLMM_ACTION_DISABLED,
  DLMM_AMOUNT_IS_ZERO,
  DLMM_EXCEEDED_SLIPPAGE,
  DLMM_NOT_CONSUMING_FULL_AMOUNT_IN,
} from "../dlmm/program";
import { NOT_TRADED_HERE, POOL_CANT_FILL, TradeRefusedError } from "./refusal";
import { TradeSendError } from "./send";

/**
 * What the page tells a member when a trade didn't go through, in plain
 * words: refusal.ts says why the page refused it, send.ts how it ended
 * after that and, where a program refused, with which of its errors. Never
 * an error's own text: that can carry whatever a node wrote into it.
 *
 * A program's refusal is read as DLMM Pro numbers its errors
 * (`dlmmRefusalOf`), into a few sentences.
 */

/** The Token program's and the System program's "not enough": both are their error 1. */
const NOT_ENOUGH = 1;

/** The member's own slippage (slippage-setting.ts), which they can widen. */
const PRICE_MOVED =
  "The price moved more than your slippage allows before the trade could be made, so it wasn't made. Trying again, or allowing more slippage, may get it through.";
const TOO_SMALL = "The amount is too small to trade.";
const WALLET_SHORT = "Your wallet doesn't hold enough for this trade.";

/**
 * What a program's refusal means for the member, on DLMM Pro
 * (app/lib/dlmm/program.ts); null for one this page doesn't know, which
 * gets the general sentence. DLMM Pro refuses a trade the pool can't take
 * whole (6020): a sale larger than the pool can pay for, a buy past the
 * top of the range. Meteora's switch over the whole of DLMM Pro with its
 * swaps off (6053, DLMM Pro 0.2.0: app/lib/dlmm/circuit-breaker.ts) gets
 * the sentence the box says while it reads the switch so. Every other
 * refusal a trade can meet there (nothing in the pool on the trade's way,
 * swaps not open to the trader, a tick array the pool doesn't take) gets
 * the general sentence: none of them is the member's to put right.
 *
 * A trade calls DLMM Pro alone, besides the System and Token programs,
 * whose errors are far below these: so these numbers are DLMM Pro's.
 */
export function dlmmRefusalOf(programError: number | null): string | null {
  switch (programError) {
    case DLMM_EXCEEDED_SLIPPAGE:
      return PRICE_MOVED;
    case DLMM_NOT_CONSUMING_FULL_AMOUNT_IN:
      return POOL_CANT_FILL;
    case DLMM_AMOUNT_IS_ZERO:
      return TOO_SMALL;
    case DLMM_ACTION_DISABLED:
      return NOT_TRADED_HERE.message;
    case NOT_ENOUGH:
      return WALLET_SHORT;
    default:
      return null;
  }
}

/** What to tell the member about a trade that failed. */
export function tradeErrorMessage(error: unknown): string {
  return tradeErrorMessageWith(error, dlmmRefusalOf);
}

/**
 * What to tell the member about a trade that failed, with a program's
 * refusal read by `refusalOf` (`dlmmRefusalOf`).
 */
export function tradeErrorMessageWith(
  error: unknown,
  refusalOf: (programError: number | null) => string | null
): string {
  if (error instanceof TradeRefusedError)
    return `${error.refusal.message} Nothing was signed, and nothing was paid.`;
  if (!(error instanceof TradeSendError))
    return "The trade couldn't be made. Nothing was sent.";
  const refusal = refusalOf(error.programError);
  switch (error.failure) {
    case "unchecked":
      return "The network couldn't be reached to check this trade, so it wasn't sent. Nothing was signed, and nothing was paid.";
    case "refused":
      return `${refusal ?? "This trade would fail, so it wasn't sent."} Nothing was signed, and nothing was paid.`;
    case "not_signed":
      return "Your wallet didn't sign. If you signed in a while ago, sign in with X again. Nothing was sent.";
    case "not_sent":
      return `${refusal ?? "The network didn't take the trade."} Nothing was traded.`;
    case "failed":
      return `${refusal ?? "The trade was refused on the chain."} Only the network fee was paid.`;
    case "expired":
      // Retry sends this very trade again (send.ts: resendTrade), never a
      // new one beside it.
      return "The trade didn't land in time. Nothing was traded. Retry sends the same trade again.";
    case "unknown":
      return "The trade was sent, but it couldn't be followed from here. Look at your balance before you try again: it may still land.";
  }
}

/**
 * Whether the same trade may be tried again from the pop-up. Not after one
 * that was sent and could no longer be followed: it may still land, and a
 * second one beside it would trade twice. After `expired` or `not_sent` a
 * Retry sends the very same signed trade again (send.ts: sameTradeOnRetry).
 */
export function tradeMayBeRetried(error: unknown): boolean {
  return !(error instanceof TradeSendError && error.failure === "unknown");
}
