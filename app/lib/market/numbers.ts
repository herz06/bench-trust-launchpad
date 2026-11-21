/**
 * A live token's numbers, from its DAMM v2 pool and the program's position
 * in it (docs/creator-withdrawal-model.md, Template and Fees): the price,
 * the market cap and what the owner is "trusted with", in SOL and, at a
 * SOL/USD rate, in dollars.
 *
 * Bench's backend works them out for its market routes
 * (app/lib/server/market-chain.ts, market-handlers.ts), and a page can work
 * out the same from accounts it has read itself. Everything in SOL is exact
 * integer math, rounded down. Dollars are for display: six significant
 * digits at a rate that is a few seconds old.
 *
 * Pure arithmetic. No server-only code.
 */
import { maxSellTokensOn } from "../amm/trade";
import {
  marketCapLamports,
  type DammPool,
  type DammPosition,
} from "../damm-pool";
import { TOTAL_SUPPLY } from "../launch-template";
import { liquidityAmounts, POOL_ENABLED, quoteSellDown } from "../trade/quote";

/** A SOL is 10^9 lamports. */
const SOL_DECIMALS = 9;
/** A token is 10^6 base units, as every Bench token's mint says. */
const TOKEN_DECIMALS = 6;

/**
 * The decimal places of a price in SOL. A token starts at about 0.00000476
 * SOL (the template's 100 SOL for 21,000,000 tokens; 0.00000238 under the
 * earlier 50 SOL), so 15 places keep ten significant digits there, and six
 * or more for any price from 0.0000000001 SOL up.
 */
export const PRICE_DECIMALS = 15;

/** The significant digits of a figure in dollars. */
export const USD_SIGNIFICANT_DIGITS = 6;

/**
 * "Trusted with": what the owner's pull would take out of the pool for them
 * right now, in lamports (decided 2026-11-19; docs/creator-withdrawal-
 * model.md, Fees). Exactly what `withdraw_all` would pay from the pool, so
 * anyone else's liquidity counts as far as the pull's price drop reaches it:
 *
 * 1. Removing the position's unlocked liquidity pays its SOL and puts its
 *    tokens back into the token's vault (quote.ts: liquidityAmounts).
 * 2. The price drop then offers half the vault, rounded down, to what is
 *    left in the pool, the anchor and any outsiders' liquidity, and stops
 *    at the pool's minimum price (quote.ts: quoteSellDown). Its SOL, after
 *    the pool's fee, is the owner's too.
 *
 * 0 where a pull would take nothing or is refused: while a restart is owed
 * (the program refuses a pull until `reseed` has run), without unlocked
 * liquidity, at the pool's minimum price, or in a pool Meteora has disabled
 * (it takes no trade, so the drop would fail, and the pull with it).
 *
 * Not in it: the owner's half of the fees the pull claims too, SOL already
 * waiting for them in the token's SOL vault (My Token shows both as
 * claimable), and what the pull costs them (its network fee and Jito's
 * tip). `position` is the program's position in `pool`; a pool's price is
 * never below its minimum.
 */
export function trustedWithLamports(input: {
  pool: DammPool;
  position: Pick<DammPosition, "unlockedLiquidity">;
  /** The token's vault (`["token_vault", mint]`): its tokens, in base units. */
  vaultTokens: bigint;
  /** The launch record's `restart_pending`. */
  restartPending: boolean;
}): bigint {
  const { pool, vaultTokens, restartPending } = input;
  const unlocked = input.position.unlockedLiquidity;
  if (
    restartPending ||
    unlocked <= 0n ||
    pool.poolStatus !== POOL_ENABLED ||
    pool.sqrtPrice <= pool.sqrtMinPrice
  )
    return 0n;
  const removed = liquidityAmounts(pool, unlocked);
  const drop = quoteSellDown(
    { ...pool, liquidity: pool.liquidity - unlocked },
    (vaultTokens + removed.tokens) / 2n
  );
  return removed.lamports + (drop?.amountOut ?? 0n);
}

/**
 * Whether the price is the pool's minimum. Nobody can sell there: the price
 * can't fall further, and at its minimum the pool has no SOL to pay a seller
 * with. A page must say so.
 */
export function atMinimum(
  pool: Pick<DammPool, "sqrtPrice" | "sqrtMinPrice">
): boolean {
  return pool.sqrtPrice === pool.sqrtMinPrice;
}

/**
 * Whether nobody can sell the token right now: no sale, of any size, would
 * bring a lamport. That is so at the pool's minimum price, and in a narrow
 * band above it too. A holder who sells as much as the pool can pay for
 * leaves the price a hair above the minimum, and from there the program
 * refuses every sale; up to a few lamports' worth of buying above the
 * minimum, a sale is filled only for nothing (quote.ts, held against the
 * program by its vectors). The price alone doesn't say this: the quote
 * does, as the pool's AMM works it out (app/lib/amm/trade.ts). A page must
 * say so.
 *
 * For a pool the quote doesn't know (not Bench's fee schedule), by its
 * price alone. A DAMM v2 pool's: a DLMM Pro pool reads as one only with
 * Bench's fee, and app/lib/dlmm/numbers.ts says the same of it.
 */
export function nobodyCanSell(pool: DammPool): boolean {
  try {
    return maxSellTokensOn(pool) === 0n;
  } catch {
    return atMinimum(pool);
  }
}

/**
 * A token's market cap, in lamports, at a pool price: the price times the
 * supply, which is the same 21,000,000 tokens for every token and never
 * changes.
 */
export function tokenMarketCapLamports(sqrtPrice: bigint): bigint {
  return marketCapLamports(sqrtPrice, TOTAL_SUPPLY);
}

/** `value`, a count of 10^-`decimals`, written out with all its decimal places. */
function fixed(value: bigint, decimals: number): string {
  if (value < 0n) throw new Error("An amount can't be negative");
  const unit = 10n ** BigInt(decimals);
  return `${value / unit}.${(value % unit).toString().padStart(decimals, "0")}`;
}

/**
 * The price in SOL per whole token at a pool price, as a decimal with
 * PRICE_DECIMALS places, rounded down: "0.000002380952380".
 *
 * `sqrtPrice` is the pool's: sqrt(lamports per base unit) in Q64.64. A token
 * is 10^6 base units and a SOL 10^9 lamports, so the price in SOL per token
 * is `sqrtPrice^2 / 2^128 / 10^3`.
 */
export function priceSol(sqrtPrice: bigint): string {
  if (sqrtPrice < 0n) throw new Error("A price can't be negative");
  const scale = 10n ** BigInt(PRICE_DECIMALS + TOKEN_DECIMALS - SOL_DECIMALS);
  return fixed((sqrtPrice * sqrtPrice * scale) >> 128n, PRICE_DECIMALS);
}

/** An amount of lamports in SOL, with all nine decimal places: "50.000000000". */
export function lamportsToSol(lamports: bigint): string {
  return fixed(lamports, SOL_DECIMALS);
}

/**
 * `value` with USD_SIGNIFICANT_DIGITS significant digits, written out in
 * full whatever its size: "8171.00", "0.000389095", "16054400". Never with
 * an exponent, which a number's own `toString` and `toPrecision` use for
 * small and for large values.
 */
function significant(value: number): string {
  if (!Number.isFinite(value) || value < 0)
    throw new Error("Not an amount in dollars");
  const [mantissa, exponent] = value
    .toExponential(USD_SIGNIFICANT_DIGITS - 1)
    .split("e");
  const digits = mantissa.replace(".", "");
  const power = Number(exponent);
  if (power < 0) return `0.${"0".repeat(-power - 1)}${digits}`;
  if (power >= digits.length - 1)
    return digits + "0".repeat(power - digits.length + 1);
  return `${digits.slice(0, power + 1)}.${digits.slice(power + 1)}`;
}

/** `solUsd` if it is a rate: dollars per SOL, a positive number. */
function rate(solUsd: number): number {
  if (!Number.isFinite(solUsd) || solUsd <= 0)
    throw new Error("Not a SOL/USD rate");
  return solUsd;
}

/**
 * What an amount of lamports is worth in dollars at `solUsd` dollars per
 * SOL, with six significant digits and no exponent: "8171.00".
 */
export function lamportsToUsd(lamports: bigint, solUsd: number): string {
  if (lamports < 0n) throw new Error("An amount can't be negative");
  return significant((Number(lamports) / 10 ** SOL_DECIMALS) * rate(solUsd));
}

/**
 * The price in dollars per whole token at a pool price and `solUsd` dollars
 * per SOL, with six significant digits and no exponent: "0.000389095".
 */
export function priceUsd(sqrtPrice: bigint, solUsd: number): string {
  if (sqrtPrice < 0n) throw new Error("A price can't be negative");
  // SOL per token: sqrtPrice^2 / 2^128 / 10^3 (see priceSol).
  const root = Number(sqrtPrice) / 2 ** 64;
  const sol = (root * root) / 10 ** (SOL_DECIMALS - TOKEN_DECIMALS);
  return significant(sol * rate(solUsd));
}
