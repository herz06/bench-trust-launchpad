/**
 * A live token's numbers from its Meteora DLMM Pro pool: the SOL in the
 * program's position, and whether anybody can sell. The DAMM v2 side is
 * ../market/numbers.ts; the price and the market cap need nothing from
 * here, because both AMMs keep the price the same way (that file's
 * `priceSol`, `priceUsd` and `tokenMarketCapLamports` take either pool's
 * `sqrtPrice`).
 *
 * Everything is exact integer math, rounded down. Pure arithmetic, no
 * server-only code.
 */
import type { DlmmBenchPool } from "./pool";
import { maxSellTokens } from "./quote";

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
 * (spike/results/20-dlmm-pro-pull.mainnet-fork.json).
 */
export function positionLamports(pool: DlmmBenchPool): bigint {
  if (pool.tickCurrent < pool.floor.tick) return 0n;
  // A pool bought empty holds the SOL of the whole range.
  const sqrtPrice =
    pool.tickCurrent >= pool.top.tick ? pool.top.sqrtPrice : pool.sqrtPrice;
  return (pool.liquidity * (sqrtPrice - pool.floor.sqrtPrice)) >> 64n;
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
