import { getBase64Encoder } from "@solana/kit";
import fc from "fast-check";
import golden from "../../../anchor/programs/bench/tests/fixtures/quote.vectors.json";
import { decodeDammPool, type DammPool } from "../damm-pool";

/**
 * Pools for the property tests of the trade's money math (quote.ts,
 * amounts.ts, plan.ts, refusal.ts): every pool account the program's own
 * test recorded (anchor/programs/bench/tests/quote_vectors.rs: three
 * templates, after pulls, with an outsider's liquidity, disabled), and the
 * same pools with their liquidity and price moved, as the hand-written
 * generator in quote.test.ts moves them. Such a pool is still a Bench pool
 * in everything its fee depends on: only the curve's state changes.
 *
 * Test-only: no module of the app imports this.
 */

/** Each distinct pool account of the vectors, decoded. */
export const RECORDED_POOLS: readonly DammPool[] = [
  ...new Set(golden.vectors.map((vector) => vector.pool)),
].map((pool) =>
  decodeDammPool(new Uint8Array(getBase64Encoder().encode(pool)))
);

/** The recorded pools Meteora hasn't disabled. */
export const ENABLED_POOLS = RECORDED_POOLS.filter(
  (pool) => pool.poolStatus === 0
);

/** A recorded pool, as it was. */
export const recordedPoolArb: fc.Arbitrary<DammPool> = fc.constantFrom(
  ...RECORDED_POOLS
);

/**
 * A recorded, enabled pool with its liquidity divided by up to a million
 * and its price anywhere from the range's minimum up to about 2^70 above
 * it (a market cap thousands of times the start's): every size and price a
 * Bench pool can come to.
 */
export const movedPoolArb: fc.Arbitrary<DammPool> = fc
  .record({
    base: fc.constantFrom(...ENABLED_POOLS),
    divisor: fc
      .integer({ min: 0, max: 20 })
      .chain((bits) => fc.bigInt({ min: 1n, max: 1n << BigInt(bits) })),
    above: fc
      .integer({ min: 0, max: 70 })
      .chain((bits) => fc.bigInt({ min: 0n, max: 1n << BigInt(bits) })),
  })
  .map(({ base, divisor, above }) => ({
    ...base,
    liquidity: base.liquidity / divisor,
    sqrtPrice: base.sqrtMinPrice + above,
  }));

/** Any of the two, enabled or not. */
export const poolArb: fc.Arbitrary<DammPool> = fc.oneof(
  recordedPoolArb,
  movedPoolArb
);
