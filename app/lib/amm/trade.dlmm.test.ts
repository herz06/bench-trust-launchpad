/**
 * The fee, the quotes, the largest buy and the depth of a pool on DLMM Pro,
 * asked of its AMM (trade.ts). On every pool of the SDK's vectors
 * (app/lib/dlmm/sdk-parity.vectors.json), every pool the program's own test
 * recorded against mainnet's DLMM Pro (anchor/programs/bench/tests/
 * fixtures/dlmm.vectors.json), and those pools moved to every size and
 * price (app/lib/dlmm/test-pools.ts):
 * - each answer is DLMM Pro's own (app/lib/dlmm/quote.ts), which
 *   app/lib/dlmm/quote.test.ts holds against the SDK and recorded.test.ts
 *   against the program, but for a buy that would end at the price of the
 *   tick below the top or above it: Bench quotes none;
 * - the largest buy is exactly the line: it ends below that price, and one
 *   lamport more doesn't;
 * - the depth is the range's virtual SOL at the price, also where a sale
 *   crossed the floor and nothing is active.
 * No network:
 *   bun test --conditions=react-server app/lib/amm/trade.dlmm.test.ts
 */
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { decodeDlmmPool } from "../dlmm/accounts";
import type { DlmmBenchPool } from "../dlmm/pool";
import { MAX_BASIS_POINT } from "../dlmm/program";
import {
  buyLimitSqrtPrice,
  feeNumerator,
  largestBuyLamports,
  maxSellTokens,
  quoteBuy,
  quoteSell,
} from "../dlmm/quote";
import {
  BENCH_STATES,
  afterTrade,
  moved,
  poolArb,
  poolNamed,
} from "../dlmm/test-pools";
import { sqrtPriceAtTick, tickArrayIndexOf } from "../dlmm/ticks";
import { propertyOptions } from "../property-testing";
import { sandwichSize } from "../trade/protection";
import { FEE_DENOMINATOR } from "../trade/quote";
import {
  DLMM_RECORD as record,
  RECORDED_ACCOUNTS,
  RECORDED_DLMM_POOLS as RECORDED,
  recordedBenchPool,
  recordedBytes as bytes,
  recordedPool,
} from "../trade/test-dlmm-pools";
import { RECORDED_POOLS } from "../trade/test-pools";
import {
  depthOn,
  feeNumeratorOn,
  isDlmmPool,
  maxBuyOn,
  maxSellTokensOn,
  quoteBuyOn,
  quoteSellOn,
} from "./trade";

const U64_MAX = (1n << 64n) - 1n;
const SOL = 1_000_000_000n;

/** Every pool of DLMM Pro's here: the SDK's and the record's. */
const ALL: DlmmBenchPool[] = [
  ...BENCH_STATES.map(({ pool }) => pool),
  ...RECORDED,
];

/** Amounts from nothing to more than a token account holds. */
const AMOUNTS = [
  0n,
  1n,
  999n,
  1_000_000n,
  SOL,
  50n * SOL,
  5_000n * SOL,
  1_000_000n * SOL,
  U64_MAX,
  U64_MAX + 1n,
];

/** The pool moved to `sqrtPrice`, inside its range, with its own liquidity. */
const at = (pool: DlmmBenchPool, sqrtPrice: bigint): DlmmBenchPool =>
  moved(pool, { sqrtPrice });

/** The same pools moved next to the line, below and above it, where buys the program fills end past it. */
const NEAR_THE_LINE = ALL.filter(
  (pool) => pool.tickCurrent < pool.top.tick
).flatMap((pool) => {
  const limit = buyLimitSqrtPrice(pool);
  return [
    limit - (1n << 40n),
    limit - 1_000n,
    limit - 1n,
    limit,
    limit + 1n,
    pool.top.sqrtPrice - 1n,
  ]
    .filter(
      (price) => price >= pool.floor.sqrtPrice && price < pool.top.sqrtPrice
    )
    .map((price) => at(pool, price));
});

describe("a DLMM Pro pool, asked of its AMM", () => {
  test("the record holds pools of every kind the box meets", () => {
    // Launches, trades on both sides of the arrays' boundary, a crossed
    // floor, pulled pools.
    expect(RECORDED.length).toBeGreaterThan(40);
    expect(
      RECORDED.some((pool) => pool.tickCurrent < pool.floor.tick)
    ).toBeTrue();
    const arrayOf = (pool: DlmmBenchPool) =>
      tickArrayIndexOf(pool.tickCurrent, pool.tickSpacing);
    expect(
      RECORDED.some((pool) => arrayOf(pool) === pool.floor.tickArrayIndex)
    ).toBeTrue();
    expect(
      RECORDED.some((pool) => arrayOf(pool) > pool.floor.tickArrayIndex)
    ).toBeTrue();
    for (const pool of ALL) expect(isDlmmPool(pool)).toBeTrue();
    for (const pool of RECORDED_POOLS) expect(isDlmmPool(pool)).toBeFalse();
  });

  test("the fee, a sale's quote and the most that can be sold are DLMM Pro's own", () => {
    let sold = 0;
    for (const pool of ALL) {
      expect(feeNumeratorOn(pool)).toBe(feeNumerator(pool));
      const most = maxSellTokens(pool);
      expect(maxSellTokensOn(pool)).toBe(most);
      for (const amount of [...AMOUNTS, most, most + 1n]) {
        const sale = quoteSellOn(pool, amount);
        expect(sale).toEqual(quoteSell(pool, amount));
        if (sale) sold += 1;
      }
    }
    expect(sold).toBeGreaterThan(0);
  });

  test("a buy's quote is DLMM Pro's own where it ends below the tick under the top, and none where it doesn't", () => {
    let bought = 0;
    let stopped = 0;
    for (const pool of [...ALL, ...NEAR_THE_LINE]) {
      const limit = buyLimitSqrtPrice(pool);
      const most = largestBuyLamports(pool);
      for (const amount of [...AMOUNTS, most, most + 1n, 2n * most]) {
        const own = quoteBuy(pool, amount);
        const quoted = quoteBuyOn(pool, amount);
        if (own && own.nextSqrtPrice < limit) {
          expect(quoted).toEqual(own);
          bought += 1;
        } else {
          expect(quoted).toBeNull();
          if (own) stopped += 1;
        }
      }
    }
    expect(bought).toBeGreaterThan(50);
    // Buys the program would fill, past the line: none is quoted. There are
    // few: a buy that ends past it brings less than a base unit, so mostly
    // nothing, and DLMM Pro's own quote is none either.
    expect(stopped).toBeGreaterThan(0);
  });

  test("DAMM v2's pools have no largest buy: their price rises as far as SOL is paid in", () => {
    for (const pool of RECORDED_POOLS) expect(maxBuyOn(pool)).toBeNull();
  });

  test("the record holds pools of every kind the box meets, each read as DLMM Pro's", () => {
    // Launches, trades on both sides of the arrays' boundary, a crossed
    // floor, pulled pools.
    expect(RECORDED.length).toBeGreaterThan(40);
    expect(
      RECORDED.some((pool) => pool.tickCurrent < pool.floor.tick)
    ).toBeTrue();
    const arrayOf = (pool: DlmmBenchPool) =>
      tickArrayIndexOf(pool.tickCurrent, pool.tickSpacing);
    expect(
      RECORDED.some((pool) => arrayOf(pool) === pool.floor.tickArrayIndex)
    ).toBeTrue();
    expect(
      RECORDED.some((pool) => arrayOf(pool) > pool.floor.tickArrayIndex)
    ).toBeTrue();
    for (const pool of ALL) {
      expect(isDlmmPool(pool)).toBeTrue();
      expect(pool.amm).toBe("dlmm");
    }
  });

  test("on every pool of the vectors and the record the fee, both quotes and the most that can be sold are DLMM Pro's own", () => {
    let bought = 0;
    let sold = 0;
    for (const pool of ALL) {
      expect(feeNumeratorOn(pool)).toBe(feeNumerator(pool));
      const most = maxSellTokens(pool);
      expect(maxSellTokensOn(pool)).toBe(most);
      const limit = buyLimitSqrtPrice(pool);
      for (const amount of [...AMOUNTS, most, most + 1n]) {
        const sale = quoteSellOn(pool, amount);
        expect(sale).toEqual(quoteSell(pool, amount));
        if (sale) sold += 1;
        // A buy as DLMM Pro fills it, below the tick under the top: Bench
        // quotes none that ends there or above it.
        const own = quoteBuy(pool, amount);
        const buy = quoteBuyOn(pool, amount);
        expect(buy).toEqual(own && own.nextSqrtPrice < limit ? own : null);
        if (buy) bought += 1;
      }
    }
    // Not only pools and amounts without a quote.
    expect(bought).toBeGreaterThan(0);
    expect(sold).toBeGreaterThan(0);
  });
});

describe("the price no buy on Bench reaches", () => {
  test("is the tick's under the top, between the access rule's target and everything a pool holds below it", () => {
    for (const vector of RECORDED_ACCOUNTS) {
      const pool = recordedPool(vector);
      if (!pool) continue;
      const limit = buyLimitSqrtPrice(pool);
      expect(limit).toBe(sqrtPriceAtTick(pool.top.tick - 1));
      // The target: increaseBps basis points of the starting price, which
      // is the floor's.
      const target = decodeDlmmPool(bytes(vector.pool)).activation!.target!;
      const reachedAt =
        (pool.floor.sqrtPrice * target.increaseBps) / MAX_BASIS_POINT;
      expect(limit).toBeLessThan(reachedAt);
      expect(reachedAt).toBeLessThanOrEqual(pool.top.sqrtPrice);
    }
  });

  test("a launch's range holds less than a fiftieth of a base unit above it", () => {
    for (const launch of record.launches) {
      const pool = recordedBenchPool(launch);
      const limit = buyLimitSqrtPrice(pool);
      // The tokens between the two prices, liquidity × (1/limit − 1/top),
      // fifty times over: still less than one base unit.
      expect(
        ((pool.liquidity << 64n) * 50n * (pool.top.sqrtPrice - limit)) /
          (limit * pool.top.sqrtPrice)
      ).toBe(0n);
    }
  });
});

describe("the largest buy", () => {
  /** What the largest buy must be: it ends below the line, and one lamport more doesn't. */
  function holdsAt(pool: DlmmBenchPool) {
    const limit = buyLimitSqrtPrice(pool);
    const most = largestBuyLamports(pool);
    expect(maxBuyOn(pool)).toBe(most);
    expect(most >= 0n && most <= U64_MAX).toBeTrue();
    if (most > 0n) {
      // DLMM Pro's own quote of it ends below the line, where it brings
      // anything at all.
      const own = quoteBuy(pool, most);
      if (own) {
        expect(own.nextSqrtPrice).toBeLessThan(limit);
        expect(quoteBuyOn(pool, most)).toEqual(own);
      }
    }
    if (most < U64_MAX) {
      // One lamport more ends on the line or past it, or isn't filled at
      // all; Bench quotes none of it.
      const more = quoteBuy(pool, most + 1n);
      if (more) expect(more.nextSqrtPrice >= limit).toBeTrue();
      expect(quoteBuyOn(pool, most + 1n)).toBeNull();
    }
    return most;
  }

  test("on every pool of the vectors and the record, and on each moved next to the line: below it, and one lamport more isn't", () => {
    let some = 0;
    for (const pool of [...ALL, ...NEAR_THE_LINE])
      if (holdsAt(pool) > 0n) some += 1;
    expect(some).toBeGreaterThan(ALL.length / 2);
  });

  test("on every pool moved to any size and price", () => {
    fc.assert(
      fc.property(poolArb, (pool) => {
        holdsAt(pool);
      }),
      propertyOptions(400)
    );
  });

  test("Bench quotes no buy above it, and every buy up to it that brings anything", () => {
    fc.assert(
      fc.property(
        poolArb,
        fc.oneof(
          fc.bigInt({ min: 1n, max: 1_000_000n }),
          fc.bigInt({ min: 1n, max: 10n ** 15n }),
          fc.bigInt({ min: 1n, max: U64_MAX })
        ),
        (pool, amount) => {
          const most = largestBuyLamports(pool);
          const quoted = quoteBuyOn(pool, amount);
          if (amount > most) expect(quoted).toBeNull();
          else expect(quoted).toEqual(quoteBuy(pool, amount));
        }
      ),
      propertyOptions(400)
    );
  });

  test("nothing at the line or above it, nor in a pool bought empty: nobody can buy there", () => {
    const pool = poolNamed("after-1-sol");
    const limit = buyLimitSqrtPrice(pool);
    expect(largestBuyLamports(at(pool, limit))).toBe(0n);
    expect(largestBuyLamports(at(pool, limit + 1n))).toBe(0n);
    expect(largestBuyLamports(at(pool, pool.top.sqrtPrice - 1n))).toBe(0n);
    expect(largestBuyLamports(at(pool, limit - 1n))).toBeGreaterThan(0n);
    for (const name of ["above-the-top", "one-token-bought-empty"]) {
      const empty = poolNamed(name);
      expect(empty.tickCurrent >= empty.top.tick).toBeTrue();
      expect(maxBuyOn(empty)).toBe(0n);
    }
  });

  test("from a floor a sale crossed, or a price below the floor, the same as from the floor itself", () => {
    // A pool a pull left with one token in its range: its largest buy is
    // one a wallet can hold, so where it is counted from shows.
    const thin = poolNamed("one-token");
    const onFloor = at(thin, thin.floor.sqrtPrice);
    const most = largestBuyLamports(onFloor);
    expect(most).toBeGreaterThan(0n);
    expect(most).toBeLessThan(U64_MAX);
    // Sold up a little, then exactly back onto the floor: its tick crossed.
    const up = afterTrade(onFloor, quoteBuy(onFloor, 1_000n * SOL)!);
    const crossed = afterTrade(up, quoteSell(up, maxSellTokens(up))!);
    expect(crossed.tickCurrent).toBe(thin.floor.tick - 1);
    expect(crossed.activeLiquidity).toBe(0n);
    expect(crossed.sqrtPrice).toBe(thin.floor.sqrtPrice);
    // And a price below the floor, which no Bench pool gets to: a buy
    // starts from the floor's there too. A thousandth below it, so far that
    // counted from there the line would lie lamports further on.
    const below = {
      ...crossed,
      sqrtPrice: thin.floor.sqrtPrice - thin.floor.sqrtPrice / 1_000n,
    };
    expect(
      ((thin.floor.sqrtPrice - below.sqrtPrice) * thin.liquidity) >> 64n
    ).toBeGreaterThan(1n);
    for (const pool of [crossed, below]) {
      expect(largestBuyLamports(pool)).toBe(most);
      holdsAt(pool);
      expect(quoteBuy(pool, most)).toEqual(quoteBuy(onFloor, most));
    }
    // The launch's pool, crossed the same way.
    const pool = poolNamed("after-1-sol");
    const sale = quoteSell(pool, maxSellTokens(pool))!;
    const launched = afterTrade(pool, sale);
    expect(largestBuyLamports(launched)).toBe(
      largestBuyLamports(at(pool, pool.floor.sqrtPrice))
    );
  });

  test("a launch's pool takes a buy far beyond any wallet's: the line costs a buyer nothing", () => {
    for (const launch of record.launches) {
      const pool = recordedBenchPool(launch);
      // u64's largest: the line lies beyond what a token account holds.
      expect(largestBuyLamports(pool)).toBe(U64_MAX);
    }
  });
});

describe("a DLMM Pro pool's depth", () => {
  test("its range's virtual SOL at the price, liquidity × √P / 2^64, rounded down, on every pool of the vectors and the record", () => {
    // 100.01748882 SOL: a launch's pool as launched, on its floor.
    expect(depthOn(poolNamed("fresh"))).toBe(100_017_488_820n);
    for (const pool of ALL) {
      expect(depthOn(pool)).toBe((pool.liquidity * pool.sqrtPrice) >> 64n);
      expect(depthOn(pool)).toBeGreaterThan(0n);
    }
  });

  test("a pool sold exactly back onto its floor keeps the depth of the floor: nothing is active there, but a buy meets the whole range", () => {
    for (const name of ["crossed", "below-the-floor"]) {
      const pool = poolNamed(name);
      expect(pool.activeLiquidity).toBe(0n);
      expect(depthOn(pool)).toBe((pool.liquidity * pool.sqrtPrice) >> 64n);
      expect(depthOn(pool)).toBeGreaterThan(0n);
    }
    const pool = poolNamed("after-1-sol");
    const crossed = afterTrade(pool, quoteSell(pool, maxSellTokens(pool))!);
    expect(depthOn(crossed)).toBe(depthOn(at(pool, pool.floor.sqrtPrice)));
  });

  test("with the fee it gives the size above which wrapping a trade pays a bot, to the lamport", () => {
    for (const pool of ALL)
      expect(sandwichSize(pool)).toBe(
        (feeNumerator(pool) * ((pool.liquidity * pool.sqrtPrice) >> 64n)) /
          FEE_DENOMINATOR
      );
  });
});
