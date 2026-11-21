/**
 * Bench pools on Meteora DLMM Pro for this folder's tests: the made-up
 * pools of sdk-parity.vectors.json (spike/scripts/22-dlmm-vectors.ts wrote
 * their accounts and what Meteora's SDK works out on each), read the way a
 * page reads a pool, and the same pools moved to every size and price for
 * the property tests.
 *
 * Test-only: no module of the app imports this.
 */
import {
  address,
  getAddressEncoder,
  getBase64Encoder,
  type Address,
} from "@solana/kit";
import fc from "fast-check";
import type { TradeQuote } from "../trade/quote";
import { DLMM_POOL_HEADER_SIZE } from "./accounts";
import { benchPoolOf, type BenchPoolInput, type DlmmBenchPool } from "./pool";
import { DLMM_PRO_PROGRAM_ADDRESS, type DlmmAccount } from "./program";
import vectors from "./sdk-parity.vectors.json";
import { tickAtSqrtPrice } from "./ticks";

export const VECTORS = vectors;

/** Account data as the vectors write it. */
export const bytes = (base64: string): Uint8Array =>
  new Uint8Array(getBase64Encoder().encode(base64));
export const fromHex = (hex: string): Uint8Array =>
  Uint8Array.from(hex.match(/../g) ?? [], (pair) => parseInt(pair, 16));
export const toHex = (data: Uint8Array): string =>
  [...data].map((byte) => byte.toString(16).padStart(2, "0")).join("");

/** An account of DLMM Pro's with this data. */
export const owned = (data: Uint8Array): DlmmAccount => ({
  owner: DLMM_PRO_PROGRAM_ADDRESS,
  data,
});

/**
 * A recorded pool's bytes as the pool of another token state. A test's
 * made-up owner has a token on a recorded pool, whose access rule names the
 * recorded token's state as the one address that may add and remove
 * liquidity; the program holds an opened pool to that (fees.rs), and so does
 * the app (fee-read.ts), so a made-up world names its own token state there.
 */
export function poolOfTokenState(
  pool: Uint8Array,
  tokenState: Address
): Uint8Array {
  const key = getAddressEncoder().encode(tokenState);
  const data = Uint8Array.from(pool);
  // The access rule after the header: swaps, adding, removing (32 bytes each).
  data.set(key, DLMM_POOL_HEADER_SIZE + 32);
  data.set(key, DLMM_POOL_HEADER_SIZE + 64);
  return data;
}

export type StateVector = (typeof vectors.states)[number];
export type TradeVector = StateVector["buys"][number];

/** The state of one tick spacing with this name. */
export function stateNamed(name: string, tickSpacing = 32): StateVector {
  const found = vectors.states.find(
    (state) => state.name === name && state.tickSpacing === tickSpacing
  );
  if (!found) throw new Error(`no state "${name}" at spacing ${tickSpacing}`);
  return found;
}

/** What a page reads of a state's pool: the pool and its two tick arrays, and the position if asked. */
export function inputOf(
  state: StateVector,
  options: { position?: boolean } = {}
): BenchPoolInput {
  return {
    address: address(state.address),
    mint: address(state.mint),
    pool: owned(bytes(state.pool)),
    floorTickArray: owned(bytes(state.floorTickArray)),
    topTickArray: owned(bytes(state.topTickArray)),
    ...(options.position ? { position: owned(bytes(state.position)) } : {}),
  };
}

/** Every state with the pool the app reads from its accounts: null where it isn't one Bench quotes. */
export const STATES: readonly {
  state: StateVector;
  pool: DlmmBenchPool | null;
}[] = vectors.states.map((state) => ({
  state,
  pool: benchPoolOf(inputOf(state)),
}));

/** The states the app reads as Bench pools. */
export const BENCH_STATES = STATES.filter(
  (entry): entry is { state: StateVector; pool: DlmmBenchPool } =>
    entry.pool !== null
);

/** A state's pool, which must be one Bench quotes. */
export function poolNamed(name: string, tickSpacing = 32): DlmmBenchPool {
  const pool = benchPoolOf(inputOf(stateNamed(name, tickSpacing)));
  if (!pool) throw new Error(`"${name}" isn't a Bench pool`);
  return pool;
}

/**
 * The pool with another liquidity, at another price inside its range: the
 * current tick is the price's own, kept inside the range as the program
 * keeps it. Still a Bench pool: only the curve's state changes.
 */
export function moved(
  pool: DlmmBenchPool,
  to: { liquidity?: bigint; sqrtPrice: bigint }
): DlmmBenchPool {
  if (to.sqrtPrice < pool.floor.sqrtPrice || to.sqrtPrice >= pool.top.sqrtPrice)
    throw new Error("a price outside the range");
  const liquidity = to.liquidity ?? pool.liquidity;
  return {
    ...pool,
    liquidity,
    activeLiquidity: liquidity,
    sqrtPrice: to.sqrtPrice,
    tickCurrent: Math.min(
      Math.max(tickAtSqrtPrice(to.sqrtPrice), pool.floor.tick),
      pool.top.tick - 1
    ),
  };
}

/**
 * The pool as a quoted trade leaves it, the way the program moves its
 * price, current tick and active liquidity. A sale that lands on the floor
 * crosses it: nothing is active afterwards and the current tick is the one
 * below the floor's. A buy that lands on the top crosses that.
 */
export function afterTrade(
  pool: DlmmBenchPool,
  quote: TradeQuote
): DlmmBenchPool {
  const sqrtPrice = quote.nextSqrtPrice;
  if (quote.side === "sell" && sqrtPrice === pool.floor.sqrtPrice)
    return {
      ...pool,
      sqrtPrice,
      tickCurrent: pool.floor.tick - 1,
      activeLiquidity: 0n,
    };
  if (quote.side === "buy" && sqrtPrice === pool.top.sqrtPrice)
    return {
      ...pool,
      sqrtPrice,
      tickCurrent: pool.top.tick,
      activeLiquidity: 0n,
    };
  return moved(pool, { sqrtPrice });
}

/** A pool of the vectors that Bench quotes, as it is. */
export const benchPoolArb: fc.Arbitrary<DlmmBenchPool> = fc.constantFrom(
  ...BENCH_STATES.map((entry) => entry.pool)
);

/** From 0 up to `most`, of every size: a number of bits first. */
const upTo = (most: bigint): fc.Arbitrary<bigint> =>
  fc
    .integer({ min: 0, max: most.toString(2).length })
    .chain((bits) => fc.bigInt({ min: 0n, max: (1n << BigInt(bits)) - 1n }))
    .map((value) => (value > most ? most : value));

/**
 * A Bench pool with its liquidity divided by up to 2^40 (after pulls a
 * pool holds whatever was unsold) and its price anywhere in the range from
 * the floor up to about 2^72 above it (a market cap millions of times the
 * start's): every size and price a Bench pool can come to.
 */
export const movedPoolArb: fc.Arbitrary<DlmmBenchPool> = fc
  .record({
    base: benchPoolArb,
    divisor: fc
      .integer({ min: 0, max: 40 })
      .chain((bits) => fc.bigInt({ min: 1n, max: 1n << BigInt(bits) })),
    above: upTo(1n << 72n),
  })
  .map(({ base, divisor, above }) => {
    const liquidity = base.liquidity / divisor;
    const sqrtPrice = base.floor.sqrtPrice + above;
    return moved(base, {
      liquidity: liquidity > 0n ? liquidity : 1n,
      sqrtPrice:
        sqrtPrice < base.top.sqrtPrice ? sqrtPrice : base.top.sqrtPrice - 1n,
    });
  });

/** Any of the two. */
export const poolArb: fc.Arbitrary<DlmmBenchPool> = fc.oneof(
  benchPoolArb,
  movedPoolArb
);

/** An address of the vectors. */
export const key = (base58: string): Address => address(base58);
