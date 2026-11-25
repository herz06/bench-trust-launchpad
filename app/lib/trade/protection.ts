/**
 * Whether a trade goes privately through Jito
 * (docs/creator-withdrawal-model.md, Fees: large trades). Nothing of it is
 * shown to the member.
 *
 * A bot that wraps a trade (buys just before it, sells just after) pays the
 * pool's fee on both of its own legs and gains only the price move the
 * member's trade makes. On the pool's curve a trade of S lamports moves the
 * price by about 2·S / depth, where depth is the pool's virtual SOL at the
 * current price (`liquidity × √P / 2^64`: app/lib/amm/trade.ts, depthOn); the
 * bot's fees come to about 2·fee of what it puts in. So wrapping pays only
 * for a trade larger than about `fee × depth`: `sandwichSize`. A trade of at
 * least half that goes privately (half, as a margin for bots with lower costs
 * and for the estimate), on a cluster that sends large trades through Jito.
 *
 * Such a trade carries a tip: an amount drawn at random within the band the
 * trade config gives, to one of Jito's tip accounts at random, so Bench's
 * trades share no recognisable amount or account. Before the press the page
 * doesn't know the amount yet, so wherever it counts SOL it counts the most
 * the tip can be (`tipToCount`): a press can't then be refused for SOL the
 * screen said was enough. The page calls it part of the network fee.
 *
 * protection.dlmm.property.test.ts plays a bot's best wrap of a buy on
 * DLMM Pro's pools: it loses below half of `sandwichSize`, and can win
 * above twice that.
 *
 * Pure arithmetic on bigints: it runs in a browser.
 */
import type { Address } from "@solana/kit";
import {
  depthOn,
  feeNumeratorOn,
  type TradePool,
  type TradeQuote,
} from "../amm/trade";
import {
  pickTipAccount,
  TRADE_MAX_TIP_LAMPORTS,
  TRADE_MIN_TIP_LAMPORTS,
} from "../jito/tip";
import type { TradeProtectionConfig } from "./config";
import { FEE_DENOMINATOR } from "./quote";

/** A private trade's tip: how much, to which of Jito's accounts. */
export type TradeProtection = { tipLamports: bigint; tipAccount: Address };

/**
 * The trade size, in lamports, above which wrapping a trade pays a bot: the
 * fee the pool charges now times its depth, both as the pool's AMM gives
 * them (app/lib/amm/trade.ts). Throws for a pool whose fee Bench doesn't
 * quote (feeNumeratorOn).
 */
export function sandwichSize(pool: TradePool): bigint {
  const depth = depthOn(pool);
  return (feeNumeratorOn(pool) * depth) / FEE_DENOMINATOR;
}

/**
 * The least SOL a large trade moves, in lamports: half of `sandwichSize`,
 * rounded up. Null for a pool whose fee Bench doesn't quote: nothing is
 * traded there (plan.ts), so nothing goes privately either.
 */
export function largeTradeFrom(pool: TradePool): bigint | null {
  try {
    return (sandwichSize(pool) + 1n) / 2n;
  } catch {
    return null;
  }
}

/**
 * The band a trade that moves `lamports` of SOL draws its tip from, or null
 * where it goes the normal way: no config, or a trade below half of
 * `sandwichSize`. The band is checked once more against the page's limits
 * (config.ts: fetchTradeConfig takes none outside them) where the money is
 * spent, so no other way in can make a member tip more than the limit.
 */
function bandFor(
  pool: TradePool,
  lamports: bigint,
  config: TradeProtectionConfig | null
): TradeProtectionConfig | null {
  if (
    config === null ||
    config.tipLowLamports < TRADE_MIN_TIP_LAMPORTS ||
    config.tipHighLamports > TRADE_MAX_TIP_LAMPORTS ||
    config.tipLowLamports > config.tipHighLamports
  )
    return null;
  const from = largeTradeFrom(pool);
  return from !== null && lamports >= from ? config : null;
}

/** The SOL a trade moves: a buy's amount, a sale's quoted proceeds. */
function solOf(side: "buy" | "sell", quote: TradeQuote): bigint {
  return side === "buy" ? quote.amountIn : quote.amountOut;
}

/**
 * What the page counts for the tip of a trade that moves `lamports` of SOL,
 * before the press: the band's high end where it would go privately, else
 * nothing. The tip drawn at the press is never more.
 */
export function tipToCount(input: {
  pool: TradePool;
  lamports: bigint;
  config: TradeProtectionConfig | null;
}): bigint {
  return (
    bandFor(input.pool, input.lamports, input.config)?.tipHighLamports ?? 0n
  );
}

/**
 * A whole number of lamports from the band's low end to its high end, both
 * included, each as likely as the next.
 */
function drawTip(config: TradeProtectionConfig, random: () => number): bigint {
  const size = Number(config.tipHighLamports - config.tipLowLamports + 1n);
  const drawn = Math.floor(random() * size);
  // A random number of 1 or more takes the high end; one below 0, or one
  // that isn't a number, the low end.
  const offset = drawn > 0 ? Math.min(drawn, size - 1) : 0;
  return config.tipLowLamports + BigInt(offset);
}

/**
 * The tip a trade carries, or null where it goes the normal way: on a
 * cluster with no protection config, or below half of `sandwichSize`. The
 * amount is drawn at random within the config's band, so Bench's trades
 * don't share one recognisable amount; the account at random among Jito's.
 */
export function protectionFor(input: {
  pool: TradePool;
  side: "buy" | "sell";
  /** The SOL the trade moves: a buy's amount, a sale's quoted proceeds. */
  quote: TradeQuote;
  config: TradeProtectionConfig | null;
  /** Default: Math.random. */
  random?: () => number;
}): TradeProtection | null {
  const band = bandFor(
    input.pool,
    solOf(input.side, input.quote),
    input.config
  );
  if (!band) return null;
  const random = input.random ?? Math.random;
  return {
    tipLamports: drawTip(band, random),
    tipAccount: pickTipAccount(random),
  };
}
