/**
 * What every Bench token's launch shares (docs/creator-withdrawal-model.md,
 * Template; docs/fee-schedule.md): the supply, the fee's schedule, the
 * starting price a starting market cap M0 gives, and the fee on the
 * presale's buy. DLMM Pro's own template is app/lib/dlmm/launch-template.ts.
 * Integer math only, mirroring the program (fee_schedule.rs).
 */

/** Every token's fixed supply in base units: 21,000,000 tokens with 6 decimals. */
export const TOTAL_SUPPLY = 21_000_000_000_000n;
/** The fee reaches its floor at this market cap, in lamports (98,240 SOL). */
export const FEE_FLOOR_MARKET_CAP = 98_240n * 1_000_000_000n;
/** The fee falls in this many steps. */
export const FEE_NUMBER_OF_PERIODS = 19n;

/**
 * The largest starting market cap that leaves the fee's schedule room to
 * fall, in lamports: a step of 1 or more is its own while
 * `(10,000 + 19)^2 * M0 <= 98,240 SOL * 10,000^2`, which holds up to
 * 97,867.749250274 SOL (the program's `has_fee_step`). The program takes no
 * template above it.
 */
export const MAX_STARTING_MARKET_CAP =
  (FEE_FLOOR_MARKET_CAP * 100_000_000n) /
  (10_000n + FEE_NUMBER_OF_PERIODS) ** 2n;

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
 * The starting price for a starting market cap of `startingMarketCap`
 * lamports: `floor(sqrt(M0 * 2^128 / supply))`, the square root of
 * lamports per base unit in Q64.64, as DLMM Pro writes a price. At it the
 * whole supply is worth M0. `set_dlmm_template` takes exactly this
 * (the program's `is_starting_sqrt_price`).
 */
export function startingSqrtPrice(startingMarketCap: bigint): bigint {
  if (startingMarketCap <= 0n || startingMarketCap >= 1n << 64n)
    throw new Error("The starting market cap must be a positive u64");
  return isqrt((startingMarketCap << 128n) / TOTAL_SUPPLY);
}

/** The pool's fee at the starting price: 1.5%, written in parts in 10^9. */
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
