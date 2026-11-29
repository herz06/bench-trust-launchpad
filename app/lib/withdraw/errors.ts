import { TradeSendError } from "../trade/send";
import { WithdrawRefusedError } from "./client";

/**
 * What the page tells a member when a withdrawal didn't go through, in plain
 * words: amounts.ts says why the page refused it, trade/send.ts how it ended
 * after that. A withdrawal is sent as a trade is, so it ends in the same
 * ways (trade/errors.ts), but in words about SOL leaving the wallet rather
 * than about a trade. Never an error's own text: that can carry whatever a
 * node wrote into it.
 */

/**
 * The System Program's error 1: the wallet held less than the transfer when
 * it ran. The only program error a withdrawal can meet.
 */
const NOT_ENOUGH = 1;

/** What to tell the member about a withdrawal that failed. */
export function withdrawalErrorMessage(error: unknown): string {
  if (error instanceof WithdrawRefusedError)
    return `${error.refusal.message} Nothing was signed, and nothing was paid.`;
  if (!(error instanceof TradeSendError))
    return "The withdrawal couldn't be made. Nothing was sent.";
  const short =
    error.programError === NOT_ENOUGH
      ? "Your wallet doesn't hold enough for this withdrawal any more."
      : null;
  switch (error.failure) {
    case "unchecked":
      return "The network couldn't be reached to check this withdrawal, so it wasn't sent. Nothing was signed, and nothing was paid.";
    case "refused":
      return `${short ?? "This withdrawal would fail, so it wasn't sent."} Nothing was signed, and nothing was paid.`;
    case "not_signed":
      return "Your wallet didn't sign. If you signed in a while ago, sign in with X again. Nothing was sent.";
    case "not_sent":
      return `${short ?? "The network didn't take the withdrawal."} No SOL left your wallet.`;
    case "failed":
      return `${short ?? "The withdrawal was refused on the chain."} Only the network fee was paid.`;
    case "expired":
      // Retry sends this very withdrawal again (trade/send.ts: resendTrade).
      return "The withdrawal didn't land in time. No SOL left your wallet. Retry sends the same withdrawal again.";
    case "unknown":
      return "The withdrawal was sent, but it couldn't be followed from here. Look at your balance before you try again: it may still land.";
  }
}
