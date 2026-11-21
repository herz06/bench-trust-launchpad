/**
 * What a trade on a Bench token's Meteora DLMM Pro pool fills for, worked
 * out from the pool's accounts the way the program's `swap` fills it: what
 * the trader receives, the fee, and the price afterwards. The DAMM v2
 * quote is ../trade/quote.ts; a page shows either before a member signs
 * and takes the trade's minimum from it, so every rounding here is the
 * program's.
 *
 * A Bench pool is one range of the token against wrapped SOL, from the
 * floor to the highest tick, with no order in it (pool.ts: benchPoolOf
 * hands out nothing else), so a swap is at most two steps: across a tick
 * where nothing is active yet, then along the curve.
 * - The fee is the schedule's at the price before the trade, on the whole
 *   trade, however many of the schedule's steps the trade crosses.
 * - A buy pays it from the SOL going in: the fee comes off, rounded up, and
 *   the rest buys tokens. A sale pays it from the SOL coming out, rounded
 *   up.
 * - The price moves along a constant-product curve with the range's
 *   liquidity, each step rounded against the trader.
 * - The swap takes the whole amount or nothing. A sale of more tokens than
 *   it takes to reach the floor is refused whole; a sale of exactly that
 *   many lands on the floor, and from there nobody can sell until someone
 *   buys.
 *
 * A port of Meteora's SDK (@meteora-ag/dlmm-pro-sdk 0.1.3, which the app
 * doesn't import: it needs web3.js v1): quote/index.ts, quoteExactIn;
 * quote/swap_step.ts, getSwapResultExactIn and
 * calculateFilledMarketMakingAmountExactIn; math/curve_math.ts; and
 * math/fee_sharing_math.ts, getExcludedFeeAmount and getIncludedFeeAmount.
 * What is left out is what a Bench pool doesn't have: orders, a fee for
 * volatility, transfer fees, a time before which swaps are closed.
 * quote.test.ts holds it to what the SDK itself quoted on the same account
 * bytes (sdk-parity.vectors.json). The SDK says its quote is what `swap`
 * does; that is held against the program itself where trades are made on
 * the real program (the program's own tests and the end-to-end tests).
 *
 * Pure arithmetic on bigints. No server-only code: it runs in a browser.
 */
import type { TradeQuote } from "../trade/quote";
import { schedulerFeeNumerator, splitFee, type FeeShares } from "./fee";
import type { DlmmBenchPool } from "./pool";
import { FEE_DENOMINATOR, MAX_FEE_NUMERATOR } from "./program";
import { sqrtPriceAtTick } from "./ticks";

/** The most a token account holds, so the most a trade can pay or bring. */
const U64_MAX = (1n << 64n) - 1n;
const U128_MAX = (1n << 128n) - 1n;

/** `a / b` rounded up, for `a` of 0 or more and a positive `b`. */
function divideUp(a: bigint, b: bigint): bigint {
  return (a + b - 1n) / b;
}

/**
 * The fee the pool charges at its current price, over FEE_DENOMINATOR:
 * Bench's schedule, counted from the floor's price (fee.ts). It takes no
 * clock: the schedule runs for 2^32 - 1 seconds from the pool's creation,
 * about 136 years.
 */
export function feeNumerator(pool: DlmmBenchPool): bigint {
  const fee = schedulerFeeNumerator(
    pool.fee,
    pool.floor.sqrtPrice,
    pool.sqrtPrice
  );
  return fee > MAX_FEE_NUMERATOR ? MAX_FEE_NUMERATOR : fee;
}

/** What one step of a swap does: towards one tick, with what is active on the way. */
type Step = {
  /** What the step took of the amount offered, the fee of a buy included. */
  taken: bigint;
  /** What it pays the trader, after the fee of a sale. */
  paid: bigint;
  fee: bigint;
  /** The price it ends at: the tick's own if it got there. */
  sqrtPrice: bigint;
};

/**
 * One step of a swap of `amount`, from `sqrtPrice` towards the tick at
 * `tickSqrtPrice`, with `liquidity` active on the way: as much of the
 * amount as it takes to reach the tick, or all of it short of the tick.
 * With nothing active the price is simply the tick's afterwards and
 * nothing is taken. Null where the program's own arithmetic overflows.
 */
function step(
  buy: boolean,
  amount: bigint,
  numerator: bigint,
  sqrtPrice: bigint,
  tickSqrtPrice: bigint,
  liquidity: bigint
): Step | null {
  // A buy pays its fee first, from what goes in.
  const feeIn = buy ? divideUp(amount * numerator, FEE_DENOMINATOR) : 0n;
  const offered = amount - feeIn;

  let used = 0n;
  let out = 0n;
  let next = tickSqrtPrice;
  if (liquidity !== 0n && tickSqrtPrice !== sqrtPrice) {
    const distance = buy
      ? tickSqrtPrice - sqrtPrice
      : sqrtPrice - tickSqrtPrice;
    if (distance < 0n) return null;
    // What reaching the tick takes, rounded up: SOL for a buy, tokens for
    // a sale.
    const toTick = buy
      ? divideUp(liquidity * distance, 1n << 64n)
      : divideUp((liquidity << 64n) * distance, tickSqrtPrice * sqrtPrice);
    if (offered >= toTick) {
      used = toTick;
    } else {
      used = offered;
      // A buy moves the sqrt price up by `offered * 2^64 / liquidity`,
      // rounded down. A sale moves it down to
      // `liquidity * price / (liquidity + offered * price)`, rounded up.
      next =
        offered === 0n
          ? sqrtPrice
          : buy
            ? sqrtPrice + (offered << 64n) / liquidity
            : divideUp(
                (liquidity << 64n) * sqrtPrice,
                (liquidity << 64n) + offered * sqrtPrice
              );
      if (next > U128_MAX) next = U128_MAX;
    }
    // Tokens for a buy, `liquidity * (next - price) / (price * next)`;
    // SOL for a sale, `liquidity * (price - next)`: both rounded down.
    out = buy
      ? ((liquidity << 64n) * (next - sqrtPrice)) / (sqrtPrice * next)
      : (liquidity * (sqrtPrice - next)) >> 64n;
    if (out > U64_MAX) return null;
  }

  if (buy) {
    // A buy that isn't used up pays the fee of what was used only. That is
    // nothing on the way across a tick where nothing is active. Where the
    // range ends with something left over the swap is refused whole, so
    // that figure shows in no quote.
    let taken = amount;
    let fee = feeIn;
    if (used < offered) {
      taken = divideUp(used * FEE_DENOMINATOR, FEE_DENOMINATOR - numerator);
      if (taken > U64_MAX) return null;
      fee = taken - used;
    }
    return { taken, paid: out, fee, sqrtPrice: next };
  }
  // A sale pays its fee from what comes out.
  const fee = divideUp(out * numerator, FEE_DENOMINATOR);
  return { taken: used, paid: out - fee, fee, sqrtPrice: next };
}

/**
 * A swap of `amountIn` on the pool, or null where the program takes
 * nothing of the kind: an amount that isn't between 1 and the largest u64,
 * more than the pool can take whole, or a trade that would bring nothing.
 */
function quote(
  pool: DlmmBenchPool,
  side: "buy" | "sell",
  amountIn: bigint
): TradeQuote | null {
  const numerator = feeNumerator(pool);
  if (amountIn <= 0n || amountIn > U64_MAX) return null;
  const buy = side === "buy";
  // The range's two ticks that lie ahead of the price as the pool has it,
  // nearest first: above the current tick for a buy, at or below it for a
  // sale.
  const ahead = buy
    ? [pool.floor, pool.top].filter((end) => pool.tickCurrent < end.tick)
    : [pool.top, pool.floor].filter((end) => pool.tickCurrent >= end.tick);

  let left = amountIn;
  let sqrtPrice = pool.sqrtPrice;
  let liquidity = pool.activeLiquidity;
  let amountOut = 0n;
  let feeLamports = 0n;
  for (const end of ahead) {
    const made = step(
      buy,
      left,
      numerator,
      sqrtPrice,
      end.sqrtPrice,
      liquidity
    );
    if (!made) return null;
    left -= made.taken;
    amountOut += made.paid;
    feeLamports += made.fee;
    sqrtPrice = made.sqrtPrice;
    if (sqrtPrice === end.sqrtPrice) {
      // The price is on the tick and the swap crosses it: the range's
      // liquidity comes in at the floor going up and at the top going
      // down, and goes out the other way.
      const entering = buy ? end === pool.floor : end === pool.top;
      liquidity += entering ? pool.liquidity : -pool.liquidity;
      if (liquidity < 0n) return null;
    }
    if (left === 0n) break;
  }
  // What isn't taken whole is refused whole; a trade that brings nothing
  // isn't one a page offers.
  if (left !== 0n || amountOut === 0n || amountOut > U64_MAX) return null;
  return {
    side,
    amountIn,
    amountOut,
    feeLamports,
    feeNumerator: numerator,
    nextSqrtPrice: sqrtPrice,
  };
}

/**
 * A buy of `lamportsIn`, or null if there is nothing to quote: an amount
 * of zero, or more than the pool takes whole. That is more than buys the
 * whole range, which under a 100 SOL template costs at least about 296,000
 * SOL for every token left in the pool. The SDK does quote a buy that
 * brings no tokens (one too small for a base unit, or whose fee leaves
 * nothing): the buyer would pay for nothing, so that is null here.
 *
 * The fee comes off what is paid, rounded up. What is left moves the sqrt
 * price up by `left * 2^64 / liquidity`, rounded down, and brings
 * `liquidity * 2^64 * (next - price) / (price * next)` base units, rounded
 * down. After a sale that landed on the floor the same holds: the range's
 * liquidity comes back in with the buy.
 */
export function quoteBuy(
  pool: DlmmBenchPool,
  lamportsIn: bigint
): TradeQuote | null {
  return quote(pool, "buy", lamportsIn);
}

/**
 * A sale of `tokensIn`, or null if there is nothing to quote: an amount of
 * zero, more tokens than it takes to bring the price to the floor (the
 * program refuses the whole sale), any sale with the price on the floor,
 * or a sale that brings no SOL (tokens worth less than a lamport, or a
 * lamport that is all fee).
 *
 * The sqrt price falls to
 * `liquidity * 2^64 * price / (liquidity * 2^64 + tokens * price)`,
 * rounded up, or to exactly the floor's for the largest sale there is
 * (`maxSellTokens`). The pool pays `liquidity * (price - next) / 2^64`
 * lamports, rounded down, and the fee comes off that, rounded up.
 */
export function quoteSell(
  pool: DlmmBenchPool,
  tokensIn: bigint
): TradeQuote | null {
  return quote(pool, "sell", tokensIn);
}

/**
 * The most tokens one sale can be filled for, in base units: the largest
 * amount `quoteSell` quotes. It takes the price exactly to the floor:
 * `liquidity * 2^64 * (price - floor) / (floor * price)`, rounded up. One
 * base unit more and the program refuses the whole sale.
 *
 * 0 where nothing can be sold for anything: with the price on the floor
 * (after a pull, and after a sale of exactly this many), and a hair above
 * it, where even this sale would bring nothing.
 */
export function maxSellTokens(pool: DlmmBenchPool): bigint {
  // A pool bought empty stands at the top's price or above; a sale starts
  // from the top's.
  const sqrtPrice =
    pool.tickCurrent >= pool.top.tick ? pool.top.sqrtPrice : pool.sqrtPrice;
  const floor = pool.floor.sqrtPrice;
  if (sqrtPrice <= floor) return 0n;
  const toFloor = divideUp(
    (pool.liquidity << 64n) * (sqrtPrice - floor),
    floor * sqrtPrice
  );
  const most = toFloor > U64_MAX ? U64_MAX : toFloor;
  // The quote has the last word: nothing where this sale brings nothing,
  // and nothing below the floor's tick, where nothing is active.
  return quoteSell(pool, most) === null ? 0n : most;
}

/**
 * The price no buy made on Bench reaches: the price of the tick one below
 * the top of the range. Every buy the trade box sends ends strictly below
 * it (app/lib/amm/trade.ts: quoteBuyOn and maxBuyOn).
 *
 * Why not the top itself: the access rule opens a Bench pool to everyone
 * once a swap takes its price to the rule's target, and the target is the
 * top's price in basis points of the floor's, rounded down
 * (launch-template.ts: targetIncreaseBps), so it can sit up to a
 * ten-thousandth of the floor's price below the top's. A buy that ends in
 * that sliver opens the pool too (docs/dlmm-pro.md, section 2, item 6).
 * The range above this tick holds less than a fiftieth of a base unit at a
 * launch's liquidity, so stopping here costs a buyer nothing, and a buy
 * made on Bench is never the one that opens a pool.
 */
export function buyLimitSqrtPrice(pool: DlmmBenchPool): bigint {
  return sqrtPriceAtTick(pool.top.tick - 1);
}

/**
 * The largest buy, in lamports, that ends below `buyLimitSqrtPrice`: the
 * most the trade box offers or sends. 0 where no buy can: a pool bought
 * empty, or one whose price is at the limit or above it.
 *
 * A buy moves the price along the range's liquidity from where it stands,
 * or from the floor's price where a sale crossed the floor (`quoteBuy`
 * starts there too). Short of the top it ends at
 * `from + (paid - fee) * 2^64 / liquidity`, rounded down, so it ends below
 * the limit exactly while what is left after the fee is less than
 * `liquidity * (limit - from) / 2^64`, rounded up. The fee is
 * `paid * fee / 10^9` rounded up, so what is left grows with what is paid,
 * and the largest buy is the one just under that line: worked out here
 * without a search, and held against the quote itself by the tests
 * (app/lib/amm/trade.dlmm.test.ts). Never more than a token account holds.
 */
export function largestBuyLamports(pool: DlmmBenchPool): bigint {
  // Bought empty: nothing is left to buy.
  if (pool.tickCurrent >= pool.top.tick) return 0n;
  const from =
    pool.tickCurrent < pool.floor.tick ? pool.floor.sqrtPrice : pool.sqrtPrice;
  const limit = buyLimitSqrtPrice(pool);
  if (from >= limit) return 0n;
  // What may be left after the fee: less than this.
  const toLimit = divideUp(pool.liquidity * (limit - from), 1n << 64n);
  // The largest `paid` with `paid - ceil(paid * fee / D) < toLimit`, which
  // is `paid * (D - fee) < toLimit * D`.
  const numerator = feeNumerator(pool);
  const most = (toLimit * FEE_DENOMINATOR - 1n) / (FEE_DENOMINATOR - numerator);
  return most > U64_MAX ? U64_MAX : most;
}

/**
 * Who gets which part of a quoted trade's fee (fee.ts: splitFee): the
 * program's position, Meteora, the referral account if the trade names
 * one, and the pool's partner where it has a share. A page that shows what
 * a trade pays Bench's referral account takes it from here.
 */
export function feeSharesOf(
  pool: DlmmBenchPool,
  quote: TradeQuote,
  referral: boolean
): FeeShares {
  return splitFee({
    fee: quote.feeLamports,
    // A quote is of a trade that brings something, so it moved something.
    moved: true,
    referral,
    partnerFeeBps: pool.partnerFeeBps,
    hasPartner: pool.hasPartner,
    launchPool: pool.launchPool,
  });
}
