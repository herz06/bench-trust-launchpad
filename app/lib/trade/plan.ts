import type { DammPool } from "../damm-pool";
import { tokensForProceeds, typedLamports, type AmountUnit } from "./amounts";
import type { TradeState } from "./chain";
import { tradeCosts } from "./instructions";
import {
  maxSellTokens,
  minimumOut,
  quoteBuy,
  quoteSell,
  type TradeQuote,
} from "./quote";
import {
  notAnAmount as notAnAmountRefusal,
  NOT_TRADED_HERE,
  tradeRefusal,
  type TradeRefusal,
  type TradeWords,
} from "./refusal";

/**
 * From what a member has put into the trade box to the trade it stands
 * for: the amount, its quote, and why it can't be sent if it can't
 * (app/components/site/trade-box.tsx). Pure, so the box only draws it, and
 * the same check runs once more on the chain's newest state right before a
 * trade is built (client.ts).
 */

/** What a member has put into the trade box. */
export type TradeForm = {
  side: "buy" | "sell";
  /** The amount field's text: what to pay for a buy, what to receive for a sale. */
  text: string;
  /** The unit the text is in: dollars with a rate, SOL without. */
  unit: AmountUnit;
  /**
   * Max was pressed: a sale of as many of the member's tokens as can be
   * sold. The text then only shows what that brings.
   */
  sellAll: boolean;
  /**
   * Max was pressed for a buy (decided 2026-11-14): all the wallet can pay
   * once the trade's own costs are put aside (`maxBuyLamports`). The text
   * then only shows that amount.
   */
  buyAll?: boolean;
};

/**
 * The most a member's wallet can pay for a buy: what it holds, less what
 * the buy needs besides its amount (the network fee, and the rent of the
 * token account it opens and of the wrapped-SOL account it borrows: the
 * same costs the refusal counts, refusal.ts). Null for a visitor, or where
 * nothing is left to pay with.
 */
export function maxBuyLamports(
  member: TradeState["member"],
  rents: TradeRents
): bigint | null {
  if (!member) return null;
  const { needed } = tradeCosts({
    side: "buy",
    hasTokenAccount: member.hasTokenAccount,
    hasWsolAccount: member.hasWsolAccount,
    tokenAccountRent: rents.tokenAccount,
  });
  const most = member.walletLamports - needed;
  return most > 0n ? most : null;
}

/** What a cluster asks an account to hold (its rent minimum), for the two kinds a trade touches. */
export type TradeRents = {
  /** A token account: 165 bytes. */
  tokenAccount: bigint;
  /** A wallet: an account without data. */
  wallet: bigint;
};

/** Who trades, and what the page writes money as. */
type TradeSetting = {
  pool: DammPool;
  /** The member's wallet and accounts (chain.ts); null for a visitor. */
  member: TradeState["member"];
  /** The token is the member's own. */
  ownToken: boolean;
  rents: TradeRents;
  /** How the box writes an amount of SOL in a refusal: a least amount up, a most amount down. */
  words: TradeWords;
};

export type TradeCheck = {
  /** The quote for the amount; null if there is none. */
  quote: TradeQuote | null;
  /**
   * Why the trade isn't sent; null if it can be. For a visitor only what
   * holds for anyone: the reasons that are a member's own need a member.
   */
  refusal: TradeRefusal | null;
};

/**
 * The quote and the refusal for a trade of a set amount: lamports to pay
 * for a buy, base units to sell for a sale.
 */
export function checkTrade(
  input: TradeSetting & {
    side: "buy" | "sell";
    amountIn: bigint | null;
    /** See `TradeAttempt.sellsForAtMost` (refusal.ts). */
    sellsForAtMost?: bigint | null;
  }
): TradeCheck {
  const { side, amountIn, pool, member } = input;
  let quote: TradeQuote | null = null;
  let maxSell = 0n;
  try {
    maxSell = maxSellTokens(pool);
    if (amountIn !== null && amountIn > 0n)
      quote =
        side === "buy" ? quoteBuy(pool, amountIn) : quoteSell(pool, amountIn);
  } catch {
    // Not a pool whose fee Bench quotes (quote.ts: feeNumerator).
    return { quote: null, refusal: NOT_TRADED_HERE };
  }
  if (!member) return { quote, refusal: null };
  return {
    quote,
    refusal: tradeRefusal({
      side,
      ownToken: input.ownToken,
      amountIn,
      quote,
      sellsForAtMost: input.sellsForAtMost ?? null,
      maxSell,
      holding: member.holding,
      walletLamports: member.walletLamports,
      costs: tradeCosts({
        side,
        hasTokenAccount: member.hasTokenAccount,
        hasWsolAccount: member.hasWsolAccount,
        tokenAccountRent: input.rents.tokenAccount,
      }),
      walletMinimum: input.rents.wallet,
      words: input.words,
    }),
  };
}

/** What the trade box shows for a form, and what a press of its button would send. */
export type TradePlan = TradeCheck & {
  side: "buy" | "sell";
  /**
   * What the trade pays in: lamports for a buy, the token's base units for
   * a sale. Null if what was typed comes to no amount.
   */
  amountIn: bigint | null;
};

/**
 * The trade a form stands for.
 *
 * - A buy pays what was typed: dollars at `solUsd`, or SOL.
 * - A sale is typed as what it should bring. It sells the fewest tokens
 *   that bring at least that much (amounts.ts: tokensForProceeds), or with
 *   Max as many of the member's tokens as the pool can pay for.
 * - Text that isn't an amount ("1,000", "-3") is said to be none, to a
 *   visitor too, where nothing weightier stands against the trade; a comma
 *   with the reason it is refused (amounts.ts: commaInAmount).
 */
export function planTrade(
  input: TradeSetting & {
    form: TradeForm;
    /** Dollars per SOL; null without a rate. */
    solUsd: number | null;
  }
): TradePlan {
  const { form, pool, member } = input;
  const typed = typedLamports(form.text, form.unit, input.solUsd);
  // Read as SOL the text needs no rate: it is an amount or it isn't.
  const buyAll = form.side === "buy" && form.buyAll === true;
  const notAnAmount =
    form.text.trim() !== "" &&
    !(form.side === "sell" && form.sellAll) &&
    !buyAll &&
    typedLamports(form.text, "sol", null) === null;
  const checked = (check: TradeCheck): TradeCheck =>
    notAnAmount && (!check.refusal || check.refusal.code === "no_amount")
      ? { quote: null, refusal: notAnAmountRefusal(form.text, form.unit) }
      : check;
  if (form.side === "buy") {
    const amountIn = buyAll ? maxBuyLamports(member, input.rents) : typed;
    return {
      side: "buy",
      amountIn,
      ...checked(checkTrade({ ...input, side: "buy", amountIn })),
    };
  }

  let amountIn: bigint | null = null;
  let sellsForAtMost: bigint | null = null;
  try {
    const holding = member?.holding ?? 0n;
    const maxSell = maxSellTokens(pool);
    const most = holding < maxSell ? holding : maxSell;
    if (form.sellAll) amountIn = most > 0n ? most : null;
    else if (typed !== null && typed > 0n) {
      amountIn = tokensForProceeds(pool, typed, holding);
      if (amountIn === null && most > 0n)
        sellsForAtMost = quoteSell(pool, most)?.amountOut ?? 0n;
    }
  } catch {
    // Not a pool Bench quotes: checkTrade says so.
  }
  return {
    side: "sell",
    amountIn,
    ...checked(
      checkTrade({ ...input, side: "sell", amountIn, sellsForAtMost })
    ),
  };
}

/** A trade as it is sent: all of `amountIn`, for at least `minimumOut`, or nothing. */
export type TradeOrder = {
  side: "buy" | "sell";
  /** Lamports for a buy, the token's base units for a sale. */
  amountIn: bigint;
  /** The least the trade may bring: 2.5% below the quote the member saw (quote.ts: minimumOut). */
  minimumOut: bigint;
};

/**
 * The order for a plan, as the member saw it when they pressed the button:
 * its amount, for at least 2.5% less than its quote. Null if the plan
 * can't be sent.
 */
export function orderOf(plan: TradePlan): TradeOrder | null {
  if (plan.refusal || !plan.quote || plan.amountIn === null) return null;
  return {
    side: plan.side,
    amountIn: plan.amountIn,
    minimumOut: minimumOut(plan.quote.amountOut),
  };
}
