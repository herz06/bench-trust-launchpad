/**
 * A live token's numbers from its Meteora DLMM Pro pool: the SOL in the
 * program's position, what the owner's pull would take of it, and whether
 * anybody can sell. The DAMM v2 side is ../market/numbers.ts; the price and
 * the market cap need nothing from here, because both AMMs keep the price
 * the same way (that file's `priceSol`, `priceUsd` and
 * `tokenMarketCapLamports` take either pool's `sqrtPrice`).
 *
 * Everything is exact integer math, rounded as DLMM Pro rounds it. Pure
 * arithmetic, no server-only code.
 */
import type { DlmmBenchPool } from "./pool";
import {
  FEE_DENOMINATOR,
  LIMIT_ORDER_PROTOCOL_FEE_BPS,
  MAX_BASIS_POINT,
} from "./program";
import { feeNumerator, maxSellTokens } from "./quote";

/**
 * The SOL in the position, in lamports: what taking the range's liquidity
 * out would pay, `liquidity * (price - floor) / 2^64`, rounded down as
 * DLMM Pro rounds a removal (the SDK's getAmountsFromLiquidity). Nothing
 * with the price on the floor, where the position is all tokens.
 *
 * It is what the range holds, not yet what a pull pays the owner: a pull
 * also sells a little into a buy order of its own to put the price on the
 * floor, and gets that SOL back less the pool's fee on it. In the
 * prototype's runs that came to about 0.000003 SOL less than this figure
 * (spike/results/20-dlmm-pro-pull.mainnet-fork.json). `pullLamports` is
 * what a pull takes.
 */
export function positionLamports(pool: DlmmBenchPool): bigint {
  if (pool.tickCurrent < pool.floor.tick) return 0n;
  // A pool bought empty holds the SOL of the whole range.
  const sqrtPrice =
    pool.tickCurrent >= pool.top.tick ? pool.top.sqrtPrice : pool.sqrtPrice;
  return (pool.liquidity * (sqrtPrice - pool.floor.sqrtPrice)) >> 64n;
}

/**
 * "Trusted with" on DLMM Pro: what the owner's pull would take out of the
 * pool for them right now, in lamports, apart from the position's fees. The
 * DAMM v2 side is ../market/numbers.ts, trustedWithLamports. It follows the
 * program's `dlmm_withdraw_all` step by step (docs/dlmm-pro.md, section 2,
 * item 4), with DLMM Pro's own rounding at each:
 *
 * - Nothing with the price on the floor or below it: the position is all
 *   tokens there, and the pull only claims.
 * - Nothing where the position holds less SOL than twice the pull's order:
 *   the pull leaves that dust in the position for the next one.
 * - Otherwise everything in the position (`positionLamports`), less what
 *   the pull's own sale costs. The removal's tokens join the vault's, and
 *   the pull sells the lesser of `orderSaleTokens` and half of them,
 *   rounded down, into its own buy order at the floor. Nothing else is in
 *   the pool by then, so the order pays `floor^2 * sale / 2^128` lamports
 *   for them, rounded down. The pool's fee at the price before the pull
 *   comes off that, rounded up, and Meteora keeps half the fee of an
 *   order's fill, rounded down. All the rest is the pull's again before it
 *   ends (the sale's proceeds, and the order's SOL when it is cancelled),
 *   so Meteora's half is all the sale costs. With no token to sell there
 *   is no sale.
 *
 * `vaultTokens` is what the token's vault (`["token_vault", mint]`) holds,
 * in base units. `orderLamports` and `orderSaleTokens` are the token's DLMM
 * Pro record's (`["dlmm_pool", mint]`): the template its pool was created
 * with.
 *
 * Not in it, as on DAMM v2: the owner's half of the fees the pull claims
 * too, SOL already waiting for them in the token's SOL vault, and what the
 * pull costs them to send.
 *
 * Ports of Meteora's SDK (dlmm-pro-sdk 0.1.3): helpers/liquidity.ts,
 * getAmountsFromLiquidity for a removal; quote/swap_step.ts,
 * calculateFilledLimitOrderAmountExactIn and tickGetAmountOut;
 * math/fee_sharing_math.ts, getExcludedFeeAmount and splitFees.
 * recorded.test.ts holds it, to the lamport, against the pulls the real
 * program made (anchor/programs/bench/tests/fixtures/dlmm.vectors.json).
 */
export function pullLamports(
  pool: DlmmBenchPool,
  pull: { vaultTokens: bigint; orderLamports: bigint; orderSaleTokens: bigint }
): bigint {
  // A pool DLMM Pro opened can't be pulled any more: the program refuses
  // it (pool.ts: dlmmPoolOpened).
  if (pool.opened) return 0n;
  const floor = pool.floor.sqrtPrice;
  if (pool.sqrtPrice <= floor) return 0n;
  const held = positionLamports(pool);
  if (held < 2n * pull.orderLamports) return 0n;

  // The tokens the removal pays out, rounded down. A pool bought empty
  // holds none.
  const top = pool.top.sqrtPrice;
  const removedTokens =
    pool.tickCurrent >= pool.top.tick
      ? 0n
      : ((pool.liquidity << 64n) * (top - pool.sqrtPrice)) /
        (pool.sqrtPrice * top);
  const half = (pull.vaultTokens + removedTokens) / 2n;
  const sale = pull.orderSaleTokens < half ? pull.orderSaleTokens : half;
  if (sale <= 0n) return held;

  // What the order pays for the sale: the tokens at the floor's price, or
  // all of the order for as many tokens as fill it. The template's sale is
  // half of what its order takes, so it never fills it.
  const price = floor * floor;
  const fills = ((pull.orderLamports << 128n) + price - 1n) / price;
  const paid = sale >= fills ? pull.orderLamports : (price * sale) >> 128n;
  const fee =
    (paid * feeNumerator(pool) + FEE_DENOMINATOR - 1n) / FEE_DENOMINATOR;
  return held - (fee * LIMIT_ORDER_PROTOCOL_FEE_BPS) / MAX_BASIS_POINT;
}

/**
 * Whether the price is on the floor: the token's starting price, to which
 * a pull returns it. The pool then holds no SOL to pay a seller with.
 */
export function onTheFloor(pool: DlmmBenchPool): boolean {
  return pool.sqrtPrice <= pool.floor.sqrtPrice;
}

/**
 * Whether nobody can sell the token right now: no sale, of any size, would
 * bring a lamport. That is so on the floor, and a hair above it too, where
 * the largest sale the pool takes would still bring nothing after the fee
 * (quote.ts: maxSellTokens). A page must say so.
 */
export function nobodyCanSell(pool: DlmmBenchPool): boolean {
  return maxSellTokens(pool) === 0n;
}
