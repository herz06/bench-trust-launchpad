import type { TradeQuote } from "../amm/trade";
import type { AccountStanding } from "../chain/token-account";
import { lamportsRounded } from "../money";
import { commaInAmount, formatTokens, type AmountUnit } from "./amounts";
import { TRADE_FEE_LAMPORTS } from "./instructions";

/**
 * Why the trade box won't send a trade, worked out before anything is
 * built or signed: one function, so the button and the note beside it can't
 * disagree (app/components/site/trade-box.tsx). What it lets through is
 * still simulated before the member signs, and the program has the last
 * word.
 */

export type TradeRefusalCode =
  | "own_token"
  | "wallet_not_plain"
  | "account_handed_away"
  | "account_delegated"
  | "not_traded_here"
  | "not_an_amount"
  | "no_amount"
  | "nothing_held"
  | "nobody_can_sell"
  | "nobody_can_buy"
  | "more_than_held"
  | "more_than_the_pool_pays"
  | "more_than_the_pool_fills"
  | "too_small"
  | "not_enough_sol";

export type TradeRefusal = { code: TradeRefusalCode; message: string };

/**
 * What a seller reads whose wallet can't pay for the sale: this, whole (the
 * user, 2026-12-02: "Not enough SOL for the network fee. thats all it
 * should say"). A sale needs the fee and the rent of the account the trade
 * opens for its SOL, which comes back; the sentence names neither sum.
 */
export const SALE_NEEDS_SOL_TEXT = "Not enough SOL for the network fee.";

/**
 * What a seller reads where nobody can sell: at its lowest price the pool
 * holds no SOL to pay a seller with, until the next buy. This, whole, in red
 * (the user, 2026-12-02: "chnage that just to Insufficient liquidity
 * written in red").
 */
export const INSUFFICIENT_LIQUIDITY = "Insufficient liquidity";

/**
 * Whether the trade box writes a refusal's words, or only acts on it:
 * - no amount yet: nothing is written, and a press asks for one;
 * - a buy the wallet can't pay for: the button is only off, and Max says
 *   what is possible (decided 2026-11-14);
 * - a sale the wallet can't pay for: written (decided 2026-12-02). No
 *   button says what is possible there: the wallet needs SOL, for the fee
 *   and for what the trade lends and gets back, and until then a holder
 *   saw a grey button and no reason.
 * - a sale with nothing held: the button is only off, as the shares and
 *   Max beside it are (the user, 2026-12-03: "this shouldnt be written in
 *   the sell box, because it makes it bigger than the buy box when
 *   switching").
 * Every other refusal is written.
 */
export function saysRefusal(
  code: TradeRefusalCode,
  side: "buy" | "sell"
): boolean {
  if (code === "no_amount" || code === "nothing_held") return false;
  if (code === "not_enough_sol") return side === "sell";
  return true;
}

/**
 * The pool can't fill a trade of the size asked: what the page says when a
 * program refuses one for that (errors.ts), and, for a buy larger than the
 * largest the pool fills on Bench, before anything is signed
 * (`more_than_the_pool_fills`).
 */
export const POOL_CANT_FILL =
  "The pool can't fill a trade of this size right now. Try a smaller amount.";

/**
 * The token's pool isn't one Bench trades on: not the pool the program
 * recorded at the token's launch (chain.ts), or one whose fee Bench can't
 * quote (app/lib/amm/trade.ts: feeNumeratorOn).
 */
export const NOT_TRADED_HERE: TradeRefusal = {
  code: "not_traded_here",
  message: "This token can't be traded on Bench right now.",
};

/**
 * The member's wallet isn't a plain wallet any more (the second review's
 * H-23): a copied session can make it a nonce account, say, whose
 * authority then takes what a sale pays into it. Bench names no other
 * wallet to trade from (decided 2026-11-26), as for a pull or a take-back
 * (app/lib/my-token/screen.ts: WALLET_NOT_PLAIN_PULL_TEXT).
 */
export const WALLET_NOT_PLAIN_TRADE_TEXT =
  "Your wallet can't receive SOL from Bench any more: it was changed into another kind of account. Bench doesn't trade from it, and has no way yet to trade from another wallet.";

/**
 * A buy whose tokens would go into an account that someone else may move
 * them out of (a delegate: the second review's H-04). The box offers
 * Revoke beside it (trade-box.tsx).
 */
export const ACCOUNT_DELEGATED_TEXT =
  "Someone else may move tokens out of your account of this token. Revoke that first: they could take what you buy.";

/** A buy whose tokens would go into the member's account of the token, which another wallet now holds. */
export const ACCOUNT_HANDED_AWAY_TEXT =
  "Your account of this token was handed to another wallet, so what you buy can't be paid into it.";

/** What was typed into the amount field isn't an amount (plan.ts). */
export const NOT_AN_AMOUNT: TradeRefusal = {
  code: "not_an_amount",
  message: "Write the amount with digits and a point, like 12.50.",
};

/**
 * `NOT_AN_AMOUNT` for `text`, typed in `unit`: where the text holds a comma,
 * with the reason it is refused (amounts.ts: commaInAmount).
 */
export function notAnAmount(text: string, unit: AmountUnit): TradeRefusal {
  const comma = commaInAmount(text, unit);
  return comma ? { code: "not_an_amount", message: comma } : NOT_AN_AMOUNT;
}

/** A trade the page refused: nothing was built, signed or sent. */
export class TradeRefusedError extends Error {
  constructor(readonly refusal: TradeRefusal) {
    super(`The trade was refused: ${refusal.code}`);
    this.name = "TradeRefusedError";
  }
}

export type TradeAttempt = {
  side: "buy" | "sell";
  /** The token is the member's own. */
  ownToken: boolean;
  /** The member's wallet is a plain wallet (chain.ts: TradeMember.walletPlain). */
  walletPlain: boolean;
  /** What stands on the member's account of the token, where a buy's tokens go (chain.ts: TradeMember.tokenAccount). */
  tokenAccount: AccountStanding;
  /**
   * What the member typed came to: lamports to pay for a buy, base units to
   * sell for a sale. Null if nothing was typed, or what was typed is no
   * amount.
   */
  amountIn: bigint | null;
  /** The quote for `amountIn` (app/lib/amm/trade.ts); null if there is none. */
  quote: TradeQuote | null;
  /** The most tokens one sale can be filled for (app/lib/amm/trade.ts: maxSellTokensOn). */
  maxSell: bigint;
  /**
   * The largest buy the pool fills on Bench, in lamports, and 0 where
   * nobody can buy (app/lib/amm/trade.ts: maxBuyOn). Null or absent where
   * no such limit is known.
   */
  maxBuy?: bigint | null;
  /** The member's tokens, in base units. */
  holding: bigint;
  /** The SOL in the member's wallet, in lamports. */
  walletLamports: bigint;
  /**
   * What the trade needs in the wallet besides what it trades with, and how
   * much of that comes back with the trade (instructions.ts: tradeCosts).
   */
  costs: { needed: bigint; returned: bigint };
  /**
   * The part of `costs.needed` that is the tip of a trade that goes
   * privately (protection.ts: tipToCount); none by default. The words call
   * it network fee, as the page does everywhere.
   */
  tipLamports?: bigint;
  /**
   * What a wallet must hold to exist: the cluster's rent minimum for an
   * account without data. A trade that would leave less in it, and not
   * nothing, fails.
   */
  walletMinimum: bigint;
  /** How the box writes an amount of SOL: in dollars with a rate, in SOL without. */
  words: TradeWords;
};

/**
 * How a refusal writes an amount of SOL, rounded the way that keeps what it
 * says true (as the deposit box's AmountWords): a least amount up, a most
 * amount down. With dollars a cent is coarser than a lamport: "this buy
 * needs $722.63", rounded to the nearest cent, could name less than it
 * needs, and the buy would be refused again with that much in the wallet.
 */
export type TradeWords = {
  /** A least amount: what a trade needs, what must stay in the wallet. */
  atLeast(lamports: bigint): string;
  /** A most amount: what the wallet holds, what comes back with a trade. */
  atMost(lamports: bigint): string;
};

/**
 * The trade box's words: dollars at `solUsd` to the cent, or SOL to the
 * lamport without a rate (money.ts: lamportsRounded). Something is never
 * written as nothing: a most amount below a cent is "less than $0.01".
 */
export function tradeWords(solUsd: number | null): TradeWords {
  const nothing = lamportsRounded(0n, solUsd, "down");
  return {
    atLeast: (lamports) => lamportsRounded(lamports, solUsd, "up"),
    atMost: (lamports) => {
      const written = lamportsRounded(lamports, solUsd, "down");
      return lamports > 0n && written === nothing
        ? `less than ${lamportsRounded(1n, solUsd, "up")}`
        : written;
    },
  };
}

/**
 * The first reason not to send `attempt`, or null if there is none.
 *
 * - **The token's own owner doesn't trade it.** An owner must never hold
 *   tokens they could sell: their income is the token's fees and what a
 *   pull pays (docs/creator-withdrawal-model.md, Rule). The program can't
 *   tell an owner's wallet from another, so the page refuses.
 * - **A wallet that isn't plain doesn't trade** (the second review's
 *   H-23): Bench's program pays SOL only into a plain wallet, and a trade
 *   would pay a sale's SOL into one that someone else may control.
 * - **A buy isn't paid into an account that isn't safe to hold it** (the
 *   second review's H-04): one another wallet holds now, or one with a
 *   delegate, who could move the tokens out at once. Revoke removes the
 *   delegate (revoke.ts). A close authority can close the account only
 *   once it is empty, so a buy into it goes through. Where another wallet
 *   holds the associated account, a buy goes into another account of the
 *   member's instead (the verification round's R-H-04-V1; chain.ts:
 *   TradeMember.buyInto), and the attempt says so: nothing is refused.
 * - **A sale the pool can't pay for.** At its lowest price a pool holds no
 *   SOL: nobody can sell until someone has bought. Above it a sale is filled
 *   whole or not at all, up to what the pool can pay.
 * - **A sale of more tokens than the member holds,** since a sale is typed
 *   in tokens (decided 2026-12-02): the note says how many they hold.
 * - **A buy the pool can't fill,** where the pool's range has a top (DLMM
 *   Pro: app/lib/amm/trade.ts, maxBuyOn). Bought up to the tick below its
 *   top, a pool has no tokens left to sell: nobody can buy until someone
 *   has sold. Below that a buy is filled up to the largest that ends there,
 *   and a larger one is refused before anything is signed, in the words
 *   the page has for a program's refusal of it (errors.ts), once the wallet
 *   has been looked at.
 * - **An amount without a quote is too small,** once the wallet has been
 *   looked at: an amount beyond every wallet has no quote either, and what
 *   is wrong with it is the wallet.
 * - **Not enough SOL.** A buy needs what it pays, the network fee and the
 *   rent of the accounts it creates, part of which comes back with the
 *   trade; a sale needs the fee and the rent it gets back. A buyer is told
 *   the sums; a seller only that the wallet lacks SOL for the network fee
 *   (`SALE_NEEDS_SOL_TEXT`). A trade that goes
 *   privately pays a tip too, which counts as network fee. And never less
 *   than the fee and the wallet's own rent minimum: the chain takes a fee
 *   only from a wallet that keeps that minimum. Every trade lends its own
 *   wrapped-SOL account a token account's rent (instructions.ts), which is
 *   more than a wallet's minimum, so that is what decides now; the
 *   minimum stays the chain's rule, and is checked all the same.
 */
export function tradeRefusal(attempt: TradeAttempt): TradeRefusal | null {
  const { side, amountIn, quote, holding, maxSell, costs, words } = attempt;
  if (attempt.ownToken)
    return {
      code: "own_token",
      message:
        "You can't trade your own token. What it earns you is its fees, and what a pull pays.",
    };
  if (!attempt.walletPlain)
    return { code: "wallet_not_plain", message: WALLET_NOT_PLAIN_TRADE_TEXT };
  if (side === "buy" && attempt.tokenAccount.handedAway)
    return { code: "account_handed_away", message: ACCOUNT_HANDED_AWAY_TEXT };
  if (side === "buy" && attempt.tokenAccount.delegate !== null)
    return { code: "account_delegated", message: ACCOUNT_DELEGATED_TEXT };

  if (side === "sell") {
    if (holding === 0n)
      return { code: "nothing_held", message: "You don't hold this token." };
    // At its lowest price the pool holds no SOL to pay a seller with, until
    // the next buy: said in the user's words (2026-12-02), in red.
    if (maxSell === 0n)
      return { code: "nobody_can_sell", message: INSUFFICIENT_LIQUIDITY };
  }
  const maxBuy = attempt.maxBuy ?? null;
  if (side === "buy" && maxBuy === 0n)
    return {
      code: "nobody_can_buy",
      message:
        "Nobody can buy this token right now. The pool has no tokens left to sell: that changes with the next sale.",
    };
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
  // What the trade itself takes out of the wallet, and what the chain asks
  // of a wallet that pays a fee: the larger of the two.
  const { walletMinimum } = attempt;
  const forTheTrade = (side === "buy" ? amountIn : 0n) + costs.needed;
  const toPayAFee = TRADE_FEE_LAMPORTS + walletMinimum;
  const needed = forTheTrade > toPayAFee ? forTheTrade : toPayAFee;
  const have = attempt.walletLamports;
  if (have < needed) {
    // A sale says this and no more (the user, 2026-12-02: "thats all it
    // should say"): the box writes it for a seller (saysRefusal), who
    // needs to know that the wallet needs SOL, not the sums behind it.
    if (side === "sell")
      return { code: "not_enough_sol", message: SALE_NEEDS_SOL_TEXT };
    // What is needed is a least amount, what the wallet holds a most one:
    // the two never read the same. Where the wallet holds a buy's own amount
    // and the fee is all the buy needs besides, the note says so.
    const networkFee = TRADE_FEE_LAMPORTS + (attempt.tipLamports ?? 0n);
    const note =
      forTheTrade < toPayAFee
        ? ` ${words.atLeast(walletMinimum)} of it has to stay in the wallet.`
        : costs.returned > 0n
          ? ` ${words.atMost(costs.returned)} of it comes back with the trade.`
          : amountIn <= have && costs.needed === networkFee
            ? " The network fee comes on top of the amount."
            : "";
    const needs = words.atLeast(needed);
    const holds = words.atMost(have);
    return {
      code: "not_enough_sol",
      message: `Not enough SOL. This buy needs ${needs} in your wallet, and you have ${holds}.${note}`,
    };
  }
  if (side === "buy" && maxBuy !== null && amountIn > maxBuy)
    return { code: "more_than_the_pool_fills", message: POOL_CANT_FILL };
  if (quote === null)
    return {
      code: "too_small",
      message: "This amount is too small to trade.",
    };
  return null;
}
