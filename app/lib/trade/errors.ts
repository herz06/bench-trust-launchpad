import { TradeRefusedError } from "./refusal";
import { TradeSendError } from "./send";

/**
 * What the page tells a member when a trade didn't go through, in plain
 * words: refusal.ts says why the page refused it, send.ts how it ended
 * after that and, where a program refused, with which of its errors. Never
 * an error's own text: that can carry whatever a node wrote into it.
 */

/** DAMM v2's own errors a trade can meet (anchor/idls/cp_amm.json). */
export const DAMM_EXCEEDED_SLIPPAGE = 6002;
export const DAMM_POOL_DISABLED = 6003;
export const DAMM_AMOUNT_IS_ZERO = 6006;
export const DAMM_PRICE_RANGE_VIOLATION = 6015;
/** The Token program's and the System program's "not enough": both are their error 1. */
const NOT_ENOUGH = 1;

/** What a program's refusal means for the member; null for one this page doesn't know. */
function refusalOf(programError: number | null): string | null {
  switch (programError) {
    // The member's own slippage (slippage-setting.ts), which they can widen.
    case DAMM_EXCEEDED_SLIPPAGE:
      return "The price moved more than your slippage allows before the trade could be made, so it wasn't made. Trying again, or allowing more slippage, may get it through.";
    case DAMM_PRICE_RANGE_VIOLATION:
      return "The pool can't fill a trade of this size right now. Try a smaller amount.";
    case DAMM_POOL_DISABLED:
      return "Trading in this pool is switched off right now.";
    case DAMM_AMOUNT_IS_ZERO:
      return "The amount is too small to trade.";
    case NOT_ENOUGH:
      return "Your wallet doesn't hold enough for this trade.";
    default:
      return null;
  }
}

/** What to tell the member about a trade that failed. */
export function tradeErrorMessage(error: unknown): string {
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
      return "The trade didn't land in time and can't any more. Nothing was traded.";
    case "unknown":
      return "The trade was sent, but it couldn't be followed from here. Look at your balance before you try again: it may still land.";
  }
}

/**
 * Whether the same trade may be tried again from the pop-up. Not after one
 * that was sent and could no longer be followed: it may still land, and a
 * second one beside it would trade twice.
 */
export function tradeMayBeRetried(error: unknown): boolean {
  return !(error instanceof TradeSendError && error.failure === "unknown");
}
