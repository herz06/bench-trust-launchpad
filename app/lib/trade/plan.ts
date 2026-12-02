import {
  maxBuyOn,
  maxSellTokensOn,
  quoteBuyOn,
  quoteSellOn,
  type TradePool,
  type TradeQuote,
} from "../amm/trade";
import { typedLamports, typedTokens, type AmountUnit } from "./amounts";
import type { TradeState } from "./chain";
import type { TradeProtectionConfig } from "./config";
import { tradeCosts } from "./instructions";
import { largeTradeFrom, tipToCount } from "./protection";
import { minimumOut } from "./quote";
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
  /**
   * The amount field's text: what to pay for a buy, the number of tokens to
   * sell for a sale (decided 2026-12-02; until then what a sale should
   * bring).
   */
  text: string;
  /**
   * The unit a buy's text is in: dollars with a rate, SOL without. A sale's
   * text is in the token, whatever this says.
   */
  unit: AmountUnit;
  /**
   * Max was pressed: a sale of all the member's tokens, 100% of them (since
   * 2026-12-02; until then as many of them as the pool could pay for). The
   * text then only shows how many that is, to one decimal (the same day:
   * amounts.ts, tokensToOneDecimal); the sale takes every token, the
   * decimals the field doesn't show too.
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
 * token account it opens and of the wrapped-SOL account it borrows for the
 * trade: the same costs the refusal counts, refusal.ts). Null for a
 * visitor, or where nothing is left to pay with.
 *
 * Where large trades go privately, a buy that large pays the most its tip
 * can be from the same SOL (protection.ts). The most is then a buy that
 * still goes privately with that put aside, or else the largest buy that
 * goes the normal way: a lamport below the line.
 *
 * And never more than the largest buy the pool fills on Bench, where it
 * has one (app/lib/amm/trade.ts: maxBuyOn): null where nobody can buy.
 * The wallet can pay for that limit wherever it can pay for more: a
 * smaller buy never needs more besides its amount than a larger one.
 */
export function maxBuyLamports(
  member: TradeState["member"],
  rents: TradeRents,
  /** The pool, and the band of a private trade's tip where there is one (the trade config). */
  privately: {
    pool: TradePool;
    protection: TradeProtectionConfig | null;
  } | null = null
): bigint | null {
  const most = walletMostToBuy(member, rents, privately);
  const limit = privately ? maxBuyOn(privately.pool) : null;
  if (most === null || limit === null) return most;
  const capped = most < limit ? most : limit;
  return capped > 0n ? capped : null;
}

/** `maxBuyLamports` as far as the wallet goes, before the pool's own limit. */
function walletMostToBuy(
  member: TradeState["member"],
  rents: TradeRents,
  privately: {
    pool: TradePool;
    protection: TradeProtectionConfig | null;
  } | null
): bigint | null {
  if (!member) return null;
  const { needed } = tradeCosts({
    side: "buy",
    hasTokenAccount: member.hasTokenAccount,
    tokenAccountRent: rents.tokenAccount,
  });
  const most = member.walletLamports - needed;
  if (most <= 0n) return null;
  if (!privately) return most;
  const tipOn = (lamports: bigint) =>
    tipToCount({
      pool: privately.pool,
      lamports,
      config: privately.protection,
    });
  const tip = tipOn(most);
  if (tip === 0n) return most;
  const paying = most - tip;
  if (paying > 0n && tipOn(paying) > 0n) return paying;
  const below = (largeTradeFrom(privately.pool) ?? 0n) - 1n;
  return below > 0n ? below : null;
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
  pool: TradePool;
  /** The member's wallet and accounts (chain.ts); null for a visitor. */
  member: TradeState["member"];
  /** The token is the member's own. */
  ownToken: boolean;
  rents: TradeRents;
  /** How the box writes an amount of SOL in a refusal: a least amount up, a most amount down. */
  words: TradeWords;
  /**
   * Where large trades go privately (the trade config, config.ts): the band
   * of their tip, which counts as network fee at the most it can be, as the
   * amount is drawn only at the press (protection.ts). None by default:
   * every trade goes the normal way.
   */
  protection?: TradeProtectionConfig | null;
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
  }
): TradeCheck {
  const { side, amountIn, pool, member } = input;
  let quote: TradeQuote | null = null;
  let maxSell = 0n;
  let maxBuy: bigint | null = null;
  try {
    maxSell = maxSellTokensOn(pool);
    maxBuy = maxBuyOn(pool);
    if (amountIn !== null && amountIn > 0n)
      quote =
        side === "buy"
          ? quoteBuyOn(pool, amountIn)
          : quoteSellOn(pool, amountIn);
  } catch {
    // Not a pool whose fee Bench quotes (app/lib/amm/trade.ts: feeNumeratorOn).
    return { quote: null, refusal: NOT_TRADED_HERE };
  }
  if (!member) return { quote, refusal: null };
  // The SOL the trade moves decides whether it would go privately: a buy's
  // amount, a sale's quoted proceeds.
  const moves = side === "buy" ? amountIn : (quote?.amountOut ?? null);
  const tipLamports =
    moves === null
      ? 0n
      : tipToCount({ pool, lamports: moves, config: input.protection ?? null });
  return {
    quote,
    refusal: tradeRefusal({
      side,
      ownToken: input.ownToken,
      walletPlain: member.walletPlain,
      // Where another wallet holds the associated account, a buy goes into
      // another account of the member's (R-H-04-V1): nothing to refuse.
      tokenAccount: member.buyInto
        ? { ...member.tokenAccount, handedAway: false }
        : member.tokenAccount,
      amountIn,
      quote,
      maxSell,
      maxBuy,
      holding: member.holding,
      walletLamports: member.walletLamports,
      costs: tradeCosts({
        side,
        hasTokenAccount: member.hasTokenAccount,
        tokenAccountRent: input.rents.tokenAccount,
        tipLamports,
      }),
      tipLamports,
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
 * - A sale sells the tokens that were typed (amounts.ts: typedTokens;
 *   decided 2026-12-02), or with Max as many of the member's tokens as the
 *   pool can pay for. The box's shares of the holding (10% to 75%) are
 *   typed amounts like any other.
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
  // Read as SOL the text needs no rate: it is an amount or it isn't. The
  // same holds for a sale's tokens, which are written the same way.
  const buyAll = form.side === "buy" && form.buyAll === true;
  const notAnAmount =
    form.text.trim() !== "" &&
    !(form.side === "sell" && form.sellAll) &&
    !buyAll &&
    typedLamports(form.text, "sol", null) === null;
  const checked = (check: TradeCheck): TradeCheck =>
    notAnAmount && (!check.refusal || check.refusal.code === "no_amount")
      ? {
          quote: null,
          // A sale's tokens have decimals, not cents: the words for SOL fit.
          refusal: notAnAmountRefusal(
            form.text,
            form.side === "sell" ? "sol" : form.unit
          ),
        }
      : check;
  if (form.side === "buy") {
    const amountIn = buyAll
      ? maxBuyLamports(member, input.rents, {
          pool,
          protection: input.protection ?? null,
        })
      : typedLamports(form.text, form.unit, input.solUsd);
    return {
      side: "buy",
      amountIn,
      ...checked(checkTrade({ ...input, side: "buy", amountIn })),
    };
  }

  let amountIn: bigint | null = null;
  if (form.sellAll) {
    // All the member holds: Max is 100% (the user, 2026-12-02: "the max
    // button on Sell should be equivalent to 100%"). Where the pool can't
    // pay for all of it, the refusal says how many it can.
    const holding = member?.holding ?? 0n;
    amountIn = holding > 0n ? holding : null;
  } else amountIn = typedTokens(form.text);
  return {
    side: "sell",
    amountIn,
    ...checked(checkTrade({ ...input, side: "sell", amountIn })),
  };
}

/** A trade as it is sent: all of `amountIn`, for at least `minimumOut`, or nothing. */
export type TradeOrder = {
  side: "buy" | "sell";
  /** Lamports for a buy, the token's base units for a sale. */
  amountIn: bigint;
  /** The least the trade may bring: the member's slippage below the quote they saw (quote.ts: minimumOut). */
  minimumOut: bigint;
  /**
   * The member's slippage, in basis points (slippage-setting.ts): the one
   * the minimum was taken with, and the one taken below a fresher quote at
   * the press (client.ts). Where none is named, as in the scripts' and the
   * tests' orders, the default (quote.ts: DEFAULT_SLIPPAGE_BPS).
   */
  slippageBps?: bigint;
};

/**
 * The order for a plan, as the member saw it when they pressed the button:
 * its amount, for at least their slippage less than its quote. Null if the
 * plan can't be sent.
 */
export function orderOf(
  plan: TradePlan,
  slippageBps: bigint
): TradeOrder | null {
  if (plan.refusal || !plan.quote || plan.amountIn === null) return null;
  return {
    side: plan.side,
    amountIn: plan.amountIn,
    minimumOut: minimumOut(plan.quote.amountOut, slippageBps),
    slippageBps,
  };
}
