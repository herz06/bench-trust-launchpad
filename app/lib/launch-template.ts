/**
 * The template every Bench token launches with
 * (docs/creator-withdrawal-model.md, Template; docs/fee-schedule.md): what
 * follows from the starting market cap M0. The program checks the same
 * numbers when the admin sets the template (`set_template`), so M0 is the
 * only free value. Integer math only, mirroring the program.
 */

/** Every token's fixed supply in base units: 21,000,000 tokens with 6 decimals. */
export const TOTAL_SUPPLY = 21_000_000_000_000n;
/** DAMM v2's global maximum sqrt price (Q64.64): the top of every pool's range. */
export const DAMM_MAX_SQRT_PRICE = 79_226_673_521_066_979_257_578_248_091n;
/** The anchor: this fraction of the launch liquidity is locked for good (1e-4). */
export const ANCHOR_DIVISOR = 10_000n;
/** The fee reaches its floor at this market cap, in lamports (98,240 SOL). */
export const FEE_FLOOR_MARKET_CAP = 98_240n * 1_000_000_000n;
/** The fee falls in this many steps. */
export const FEE_NUMBER_OF_PERIODS = 19n;

export type LaunchTemplate = {
  /** M0, in lamports. */
  startingMarketCap: bigint;
  /** floor(sqrt(M0 / supply) * 2^64): the starting price as DAMM v2 stores it. */
  sqrtMinPrice: bigint;
  /** The fee scheduler's `sqrt_price_step_bps`. */
  feeSqrtPriceStepBps: number;
  /** Liquidity of the token-only position holding the full supply. */
  launchLiquidity: bigint;
  /** The slice of it locked for good. */
  anchorLiquidity: bigint;
};

/** Integer square root (floor), Newton's method from above. */
export function isqrt(n: bigint): bigint {
  if (n < 0n) throw new Error("isqrt of a negative number");
  if (n < 2n) return n;
  let x0 = 1n << (BigInt(n.toString(2).length) / 2n + 1n);
  let x1 = (x0 + n / x0) >> 1n;
  while (x1 < x0) {
    x0 = x1;
    x1 = (x0 + n / x0) >> 1n;
  }
  return x0;
}

/**
 * The template for a starting market cap of `startingMarketCap` lamports:
 * - `sqrtMinPrice = floor(sqrt(M0 * 2^128 / supply))`;
 * - the fee step is the largest with `(10,000 + 19 * step)^2 * M0 <= 98,240 SOL * 10^8`
 *   (`(sqrt(98,240 / M0) - 1) * 10,000 / 19`, rounded down);
 * - `launchLiquidity = floor(supply * sqrtMin * sqrtMax / (sqrtMax - sqrtMin))`.
 */
export function launchTemplate(startingMarketCap: bigint): LaunchTemplate {
  if (startingMarketCap <= 0n || startingMarketCap >= 1n << 64n)
    throw new Error("The starting market cap must be a positive u64");
  const sqrtMinPrice = isqrt((startingMarketCap << 128n) / TOTAL_SUPPLY);
  if (sqrtMinPrice <= 0n || sqrtMinPrice >= DAMM_MAX_SQRT_PRICE)
    throw new Error("The starting price is outside DAMM v2's range");
  // (10,000 + 19 * step)^2 <= floor(98,240 SOL * 10^8 / M0)
  const top = isqrt((FEE_FLOOR_MARKET_CAP * 100_000_000n) / startingMarketCap);
  if (top < 10_000n + FEE_NUMBER_OF_PERIODS)
    throw new Error("The starting market cap is at or above the fee's floor");
  const step = (top - 10_000n) / FEE_NUMBER_OF_PERIODS;
  if (step > 0xffff_ffffn) throw new Error("The fee step doesn't fit a u32");
  const launchLiquidity =
    (TOTAL_SUPPLY * sqrtMinPrice * DAMM_MAX_SQRT_PRICE) /
    (DAMM_MAX_SQRT_PRICE - sqrtMinPrice);
  if (launchLiquidity >= 1n << 128n)
    throw new Error("The launch liquidity doesn't fit a u128");
  return {
    startingMarketCap,
    sqrtMinPrice,
    feeSqrtPriceStepBps: Number(step),
    launchLiquidity,
    anchorLiquidity: launchLiquidity / ANCHOR_DIVISOR,
  };
}

/** The pool's fee at the starting price: 1.5%, as DAMM v2 writes it (parts in 10^9). */
export const FEE_CLIFF_NUMERATOR = 15_000_000n;
const FEE_DENOMINATOR = 1_000_000_000n;

/**
 * The pool's fee on the presale buy, in lamports: 1.5% of it, rounded up. The
 * buy starts at the starting price, so the whole of it pays the top fee
 * (docs/fee-schedule.md, section 5, item 5).
 */
export function presaleFee(presaleLamports: bigint): bigint {
  return (
    (presaleLamports * FEE_CLIFF_NUMERATOR + FEE_DENOMINATOR - 1n) /
    FEE_DENOMINATOR
  );
}

/**
 * The tokens (base units) a trusted sale of `presaleLamports` buys at launch:
 * with `S` the presale after the pool's fee,
 * `supply * S / (M0 + S * (1 - sqrtMin / sqrtMax))`.
 *
 * The curve in docs/creator-withdrawal-model.md (Template),
 * `supply * S / (M0 + S)`, is for a range without a top. The pool's range ends
 * at DAMM v2's maximum price, which gives slightly more: at most 1.1 parts in
 * 10^11 for M0 = 50 SOL. DAMM v2's own rounding can move the result by a base
 * unit.
 */
export function presaleTokens(
  template: LaunchTemplate,
  presaleLamports: bigint
): bigint {
  const net = presaleLamports - presaleFee(presaleLamports);
  return (
    (TOTAL_SUPPLY * net * DAMM_MAX_SQRT_PRICE) /
    (template.startingMarketCap * DAMM_MAX_SQRT_PRICE +
      net * (DAMM_MAX_SQRT_PRICE - template.sqrtMinPrice))
  );
}

/**
 * The pool's sqrt price right after the presale buy, the opening price:
 * `sqrtMin + S * 2^128 / liquidity`, with `S` the presale after the fee.
 */
export function openingSqrtPrice(
  template: LaunchTemplate,
  presaleLamports: bigint
): bigint {
  const net = presaleLamports - presaleFee(presaleLamports);
  return template.sqrtMinPrice + (net << 128n) / template.launchLiquidity;
}

/** Lamports for an amount in SOL written as a decimal ("50", "0.5"), exactly. */
export function solToLamports(sol: string): bigint {
  const match = /^(\d+)(?:\.(\d{1,9}))?$/.exec(sol.trim());
  if (!match)
    throw new Error(
      "Not an amount in SOL (digits, optionally a point and up to 9 decimals)"
    );
  const [, whole, fraction = ""] = match;
  return BigInt(whole) * 1_000_000_000n + BigInt(fraction.padEnd(9, "0"));
}
