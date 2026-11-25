/**
 * Property tests of the DLMM Pro trade quote (quote.ts) over the made-up
 * Bench pools of the vectors and those pools moved to every size and price
 * (test-pools.ts). quote.test.ts holds the quote to Meteora's SDK trade by
 * trade; here what must hold for any pool and any amount:
 * - against the exact curve, in rationals: a trader never receives more
 *   than the constant-product curve gives, nor pays a smaller fee than the
 *   schedule's;
 * - a quote never takes more out of the pool than the range holds;
 * - more in never brings less out, and a higher price is never cheaper;
 * - a trade split in two never brings more than the whole, where both
 *   halves pay the same fee;
 * - a buy and the sale of what it bought never pays, nor a sale and the
 *   buy with what it brought;
 * - the most one sale can be filled for is exactly the boundary of what is
 *   quoted, and lands exactly on the floor.
 * No network:
 *   bun test --conditions=react-server app/lib/dlmm/quote.property.test.ts
 */
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { propertyOptions } from "../property-testing";
import { schedulerFeeNumerator } from "./fee";
import { DLMM_RECORD, recordedPool } from "../trade/test-dlmm-pools";
import { nobodyCanSell, onTheFloor, positionLamports } from "./numbers";
import { benchPoolOf, type DlmmBenchPool } from "./pool";
import { FEE_DENOMINATOR } from "./program";
import { feeNumerator, maxSellTokens, quoteBuy, quoteSell } from "./quote";
import {
  afterTrade,
  benchPoolArb,
  inputOf,
  movedPoolArb,
  poolArb,
  stateNamed,
} from "./test-pools";

const U64_MAX = (1n << 64n) - 1n;
const Q64 = 1n << 64n;
const least = (a: bigint, b: bigint) => (a < b ? a : b);

/** From 1 up to `most`, of every size: a number of bits, then an amount of no more. */
const upTo = (most: bigint) =>
  most < 1n
    ? fc.constant(1n)
    : fc
        .integer({ min: 0, max: 64 })
        .chain((bits) =>
          fc.bigInt({ min: 1n, max: least(most, 1n << BigInt(bits)) })
        );

/** Lamports or base units of every size a token account can hold. */
const amountArb = fc.oneof(
  fc.bigInt({ min: 1n, max: 1_000_000n }),
  fc.bigInt({ min: 1n, max: 10n ** 12n }),
  fc.bigInt({ min: 1n, max: U64_MAX }),
  fc.constant(U64_MAX)
);

/**
 * A pool with an amount of tokens up to the most it pays for: most random
 * amounts are more than a pool can pay for, and would test refusals only.
 * Null for a pool nobody can sell into (one on the floor, or a hair above
 * it): such a draw is passed over, and `overSales` sees to it that enough
 * aren't.
 */
const saleArb = (pools: fc.Arbitrary<DlmmBenchPool>) =>
  pools.chain((pool) => {
    const most = maxSellTokens(pool);
    return most === 0n
      ? fc.constant(null)
      : fc.tuple(
          fc.constant(pool),
          fc.oneof(
            upTo(most),
            fc.bigInt({ min: 1n, max: most }),
            fc.constant(most)
          )
        );
  });

/**
 * Holds `check` for sales of every size on pools someone can sell into,
 * and that at least a fifth of the pools drawn were such: many of the
 * moved pools hold next to nothing, or stand a hair above the floor.
 * (Drawing until one can be sold into, as a filter does, would never end
 * if none could at all.)
 */
function overSales<T>(
  sales: fc.Arbitrary<T | null>,
  runs: number,
  check: (sale: T) => void
): void {
  const options = propertyOptions<[T | null]>(runs);
  let held = 0;
  fc.assert(
    fc.property(sales, (sale) => {
      if (sale === null) return;
      held++;
      check(sale);
    }),
    options
  );
  expect(held * 5).toBeGreaterThan(options.numRuns ?? runs);
}

/** The tokens in the range at the pool's price, as a removal pays them out. */
function positionTokens(pool: DlmmBenchPool): bigint {
  if (pool.tickCurrent >= pool.top.tick) return 0n;
  const price =
    pool.tickCurrent < pool.floor.tick ? pool.floor.sqrtPrice : pool.sqrtPrice;
  return (
    ((pool.liquidity << 64n) * (pool.top.sqrtPrice - price)) /
    (price * pool.top.sqrtPrice)
  );
}

describe("a buy", () => {
  test("never brings more than the curve gives, and pays the schedule's fee", () => {
    fc.assert(
      fc.property(poolArb, amountArb, (pool, lamports) => {
        const quote = quoteBuy(pool, lamports);
        if (!quote) return;
        const { liquidity: L } = pool;
        // A pool crossed below the floor starts from the floor's price.
        const P =
          pool.tickCurrent < pool.floor.tick
            ? pool.floor.sqrtPrice
            : pool.sqrtPrice;
        const numerator = schedulerFeeNumerator(
          pool.fee,
          pool.floor.sqrtPrice,
          pool.sqrtPrice
        );
        expect(quote.feeNumerator).toBe(numerator);
        // The fee is the schedule's share of what is paid, rounded up.
        expect(
          quote.feeLamports * FEE_DENOMINATOR >= lamports * numerator
        ).toBe(true);
        expect(
          (quote.feeLamports - 1n) * FEE_DENOMINATOR < lamports * numerator
        ).toBe(true);
        const net = lamports - quote.feeLamports;
        // On the curve x * y = L^2, `net` lamports buy exactly
        // L * 2^64 * net * 2^64 / (P * (P * L + net * 2^64)) base units.
        expect(
          quote.amountOut * P * (P * L + net * Q64) <= L * Q64 * net * Q64
        ).toBe(true);
        // And the price ends no higher than the curve puts it.
        expect((quote.nextSqrtPrice - P) * L <= net * Q64).toBe(true);
        expect(quote.nextSqrtPrice > P).toBe(true);
        expect(quote.amountIn).toBe(lamports);
        expect(quote.side).toBe("buy");
      }),
      propertyOptions(500)
    );
  });

  test("never brings more tokens than the range holds", () => {
    fc.assert(
      fc.property(poolArb, amountArb, (pool, lamports) => {
        const quote = quoteBuy(pool, lamports);
        if (!quote) return;
        expect(quote.amountOut <= positionTokens(pool)).toBe(true);
        expect(quote.nextSqrtPrice <= pool.top.sqrtPrice).toBe(true);
      }),
      propertyOptions(500)
    );
  });

  test("more lamports never bring fewer tokens", () => {
    fc.assert(
      fc.property(poolArb, amountArb, amountArb, (pool, a, b) => {
        const [less, more] = a < b ? [a, b] : [b, a];
        const [small, large] = [quoteBuy(pool, less), quoteBuy(pool, more)];
        if (!small || !large) return;
        expect(large.amountOut >= small.amountOut).toBe(true);
        expect(large.nextSqrtPrice >= small.nextSqrtPrice).toBe(true);
        expect(large.feeLamports >= small.feeLamports).toBe(true);
      }),
      propertyOptions(300)
    );
  });

  test("the same lamports never buy more at a higher price, in the same fee step", () => {
    fc.assert(
      fc.property(
        movedPoolArb,
        amountArb,
        upTo(1n << 60n),
        (pool, lamports, up) => {
          const higher = pool.sqrtPrice + up;
          if (higher >= pool.top.sqrtPrice) return;
          const moved = afterTrade(pool, {
            side: "buy",
            amountIn: 0n,
            amountOut: 0n,
            feeLamports: 0n,
            feeNumerator: 0n,
            nextSqrtPrice: higher,
          });
          // A lower fee further up can make up for the price.
          if (feeNumerator(moved) !== feeNumerator(pool)) return;
          const [low, high] = [
            quoteBuy(pool, lamports),
            quoteBuy(moved, lamports),
          ];
          if (!low || !high) return;
          expect(high.amountOut <= low.amountOut).toBe(true);
        }
      ),
      propertyOptions(300)
    );
  });
});

describe("a sale", () => {
  test("never brings more than the curve gives, and pays the schedule's fee", () => {
    overSales(saleArb(poolArb), 500, ([pool, tokens]) => {
      const quote = quoteSell(pool, tokens);
      if (!quote) return;
      const { liquidity: L } = pool;
      // A pool bought empty starts from the top's price.
      const P =
        pool.tickCurrent >= pool.top.tick ? pool.top.sqrtPrice : pool.sqrtPrice;
      const numerator = schedulerFeeNumerator(
        pool.fee,
        pool.floor.sqrtPrice,
        pool.sqrtPrice
      );
      expect(quote.feeNumerator).toBe(numerator);
      const gross = quote.amountOut + quote.feeLamports;
      // The fee is the schedule's share of what the pool pays, rounded up.
      expect(quote.feeLamports * FEE_DENOMINATOR >= gross * numerator).toBe(
        true
      );
      expect(
        (quote.feeLamports - 1n) * FEE_DENOMINATOR < gross * numerator
      ).toBe(true);
      // On the curve, `tokens` base units bring exactly
      // L * tokens * P^2 / (2^64 * (L * 2^64 + tokens * P)) lamports.
      expect(gross * Q64 * (L * Q64 + tokens * P) <= L * tokens * P * P).toBe(
        true
      );
      // The price never ends below the floor, nor below where the curve
      // puts it.
      expect(quote.nextSqrtPrice >= pool.floor.sqrtPrice).toBe(true);
      expect(
        quote.nextSqrtPrice * (L * Q64 + tokens * P) >= L * Q64 * P ||
          quote.nextSqrtPrice === pool.floor.sqrtPrice
      ).toBe(true);
      expect(quote.nextSqrtPrice < P).toBe(true);
      expect(quote.amountIn).toBe(tokens);
      expect(quote.side).toBe("sell");
    });
  });

  test("never brings more SOL than the range holds", () => {
    overSales(saleArb(poolArb), 500, ([pool, tokens]) => {
      const quote = quoteSell(pool, tokens);
      if (!quote) return;
      expect(
        quote.amountOut + quote.feeLamports <= positionLamports(pool)
      ).toBe(true);
    });
  });

  test("more tokens never bring fewer lamports", () => {
    overSales(
      saleArb(poolArb).chain((sale) =>
        sale === null
          ? fc.constant(null)
          : fc.tuple(fc.constant(sale[0]), fc.constant(sale[1]), upTo(sale[1]))
      ),
      300,
      ([pool, more, less]) => {
        const [small, large] = [quoteSell(pool, less), quoteSell(pool, more)];
        if (!large) {
          // What the larger doesn't bring, the smaller doesn't either.
          expect(small).toBeNull();
          return;
        }
        if (!small) return;
        expect(large.amountOut >= small.amountOut).toBe(true);
        expect(large.nextSqrtPrice <= small.nextSqrtPrice).toBe(true);
      }
    );
  });
});

describe("what no pool takes", () => {
  test("a pool whose swaps are off, an empty one, nothing, and more than a token account holds are no quote", () => {
    // A pool whose swaps are switched off, and one that holds nothing (a
    // buy into it, and the pull that left it so, as the real program
    // recorded them), don't read as Bench pools: nothing is quoted on them.
    expect(benchPoolOf(inputOf(stateNamed("swaps-switched-off")))).toBeNull();
    expect(recordedPool(DLMM_RECORD.trades[28])).toBeNull();
    expect(recordedPool(DLMM_RECORD.pulls[10])).toBeNull();
    fc.assert(
      fc.property(
        poolArb,
        amountArb,
        fc.bigInt({ min: 1n, max: U64_MAX }),
        (pool, amount, beyond) => {
          for (const quote of [quoteBuy, quoteSell]) {
            expect(quote(pool, 0n)).toBeNull();
            expect(quote(pool, -amount)).toBeNull();
            expect(quote(pool, U64_MAX + beyond)).toBeNull();
          }
        }
      ),
      propertyOptions(200)
    );
  });

  test("any amount a token account holds is quoted, unless the curve says why not", () => {
    fc.assert(
      fc.property(movedPoolArb, amountArb, (pool, lamports) => {
        if (quoteBuy(pool, lamports)) return;
        // Then the fee leaves nothing, or what is left moves the price past
        // the range's top, or brings no whole base unit.
        const fee =
          (lamports * feeNumerator(pool) + FEE_DENOMINATOR - 1n) /
          FEE_DENOMINATOR;
        const net = lamports - fee;
        const { liquidity: L } = pool;
        const P =
          pool.tickCurrent < pool.floor.tick
            ? pool.floor.sqrtPrice
            : pool.sqrtPrice;
        const end = P + (net * Q64) / L;
        const exactOut = end === P ? 0n : (L * Q64 * (end - P)) / (P * end);
        expect(net <= 0n || end > pool.top.sqrtPrice || exactOut === 0n).toBe(
          true
        );
      }),
      propertyOptions(400)
    );
  });
});

describe("the largest sale", () => {
  test("is exactly the boundary of what is quoted, and lands on the floor", () => {
    fc.assert(
      fc.property(poolArb, (pool) => {
        const most = maxSellTokens(pool);
        expect(nobodyCanSell(pool)).toBe(most === 0n);
        if (most === 0n) {
          // Nothing at all can be sold for anything.
          for (const tokens of [1n, 1_000n, 10n ** 9n, U64_MAX])
            expect(quoteSell(pool, tokens)).toBeNull();
          return;
        }
        const quote = quoteSell(pool, most)!;
        expect(quote).not.toBeNull();
        expect(quote.amountOut > 0n).toBe(true);
        if (most < U64_MAX) {
          expect(quote.nextSqrtPrice).toBe(pool.floor.sqrtPrice);
          expect(quoteSell(pool, most + 1n)).toBeNull();
          // It takes out all the SOL the range holds.
          expect(quote.amountOut + quote.feeLamports).toBe(
            positionLamports(pool)
          );
          // And leaves a pool on the floor in which nobody can sell.
          const after = afterTrade(pool, quote);
          expect(onTheFloor(after)).toBe(true);
          expect(after.activeLiquidity).toBe(0n);
          expect(after.tickCurrent).toBe(pool.floor.tick - 1);
          expect(nobodyCanSell(after)).toBe(true);
          expect(positionLamports(after)).toBe(0n);
        }
      }),
      propertyOptions(500)
    );
  });

  test("every smaller sale ends at or above the floor, and brings something unless its fee takes all the curve pays; where the largest is 0, no sale of any size brings anything", () => {
    fc.assert(
      fc.property(
        fc.oneof(saleArb(poolArb), fc.tuple(poolArb, amountArb)),
        (sale) => {
          if (sale === null) return;
          const [pool, tokens] = sale;
          const most = maxSellTokens(pool);
          const quote = quoteSell(pool, tokens);
          if (most === 0n || tokens > most) {
            expect(quote).toBeNull();
            return;
          }
          if (quote) {
            // Never refused for its range: it ends on the floor at the lowest.
            expect(quote.nextSqrtPrice >= pool.floor.sqrtPrice).toBe(true);
            return;
          }
          // Filled for nothing: the fee takes all the curve pays for it.
          const { liquidity: L } = pool;
          const P =
            pool.tickCurrent >= pool.top.tick
              ? pool.top.sqrtPrice
              : pool.sqrtPrice;
          const gross = (L * tokens * P * P) / (Q64 * (L * Q64 + tokens * P));
          const fee =
            (gross * feeNumerator(pool) + FEE_DENOMINATOR - 1n) /
            FEE_DENOMINATOR;
          expect(gross - fee <= 0n).toBe(true);
        }
      ),
      propertyOptions(500)
    );
  });

  test("on the floor nobody can sell, whatever the pool holds", () => {
    fc.assert(
      fc.property(
        benchPoolArb,
        upTo(1n << 100n),
        amountArb,
        (base, liquidity, tokens) => {
          const pool: DlmmBenchPool = {
            ...base,
            liquidity,
            activeLiquidity: liquidity,
            sqrtPrice: base.floor.sqrtPrice,
            tickCurrent: base.floor.tick,
          };
          expect(maxSellTokens(pool)).toBe(0n);
          expect(quoteSell(pool, tokens)).toBeNull();
          expect(onTheFloor(pool)).toBe(true);
          expect(positionLamports(pool)).toBe(0n);
        }
      ),
      propertyOptions()
    );
  });
});

describe("two trades", () => {
  test("a buy split in two never brings more than the whole, in one fee step", () => {
    fc.assert(
      fc.property(
        movedPoolArb,
        upTo(10n ** 15n),
        upTo(10n ** 15n),
        (pool, first, second) => {
          const whole = quoteBuy(pool, first + second);
          const a = quoteBuy(pool, first);
          if (!whole || !a) return;
          const between = afterTrade(pool, a);
          if (feeNumerator(between) !== feeNumerator(pool)) return;
          const b = quoteBuy(between, second);
          if (!b) return;
          expect(a.amountOut + b.amountOut <= whole.amountOut).toBe(true);
          expect(b.nextSqrtPrice <= whole.nextSqrtPrice).toBe(true);
        }
      ),
      propertyOptions(300)
    );
  });

  test("a sale split in two never brings more than the whole, in one fee step", () => {
    overSales(
      saleArb(movedPoolArb).chain((sale) =>
        sale === null
          ? fc.constant(null)
          : fc.tuple(fc.constant(sale[0]), fc.constant(sale[1]), upTo(sale[1]))
      ),
      300,
      ([pool, tokens, first]) => {
        if (first >= tokens) return;
        const whole = quoteSell(pool, tokens);
        const a = quoteSell(pool, first);
        if (!whole || !a) return;
        const between = afterTrade(pool, a);
        if (feeNumerator(between) !== feeNumerator(pool)) return;
        const b = quoteSell(between, tokens - first);
        if (!b) return;
        expect(a.amountOut + b.amountOut <= whole.amountOut).toBe(true);
      }
    );
  });

  test("a buy and the sale of what it bought never pays", () => {
    fc.assert(
      fc.property(poolArb, amountArb, (pool, lamports) => {
        const bought = quoteBuy(pool, lamports);
        if (!bought) return;
        const after = afterTrade(pool, bought);
        // The tokens bought can always be sold back whole: the price
        // started no lower than the floor.
        expect(
          bought.amountOut <= maxSellTokens(after) ||
            maxSellTokens(after) === 0n
        ).toBe(true);
        const sold = quoteSell(after, bought.amountOut);
        if (!sold) return;
        expect(sold.amountOut < lamports).toBe(true);
        // What is lost is at least the two fees.
        expect(
          lamports - sold.amountOut >= bought.feeLamports + sold.feeLamports
        ).toBe(true);
        // And the price is back no lower than it started.
        expect(
          sold.nextSqrtPrice >=
            (pool.tickCurrent < pool.floor.tick
              ? pool.floor.sqrtPrice
              : pool.sqrtPrice)
        ).toBe(true);
      }),
      propertyOptions(500)
    );
  });

  test("a sale and the buy with what it brought never pays", () => {
    overSales(saleArb(poolArb), 500, ([pool, tokens]) => {
      const sold = quoteSell(pool, tokens);
      if (!sold) return;
      const after = afterTrade(pool, sold);
      const bought = quoteBuy(after, sold.amountOut);
      if (!bought) return;
      expect(bought.amountOut < tokens).toBe(true);
      expect(bought.nextSqrtPrice <= pool.sqrtPrice).toBe(true);
    });
  });

  test("a pool after any trade is still one the quote reads right: inside its range, or crossed onto an end", () => {
    fc.assert(
      fc.property(poolArb, amountArb, fc.boolean(), (pool, amount, buy) => {
        const quote = buy ? quoteBuy(pool, amount) : quoteSell(pool, amount);
        if (!quote) return;
        const after = afterTrade(pool, quote);
        expect(after.sqrtPrice >= pool.floor.sqrtPrice).toBe(true);
        expect(after.sqrtPrice <= pool.top.sqrtPrice).toBe(true);
        expect(after.liquidity).toBe(pool.liquidity);
        const inside =
          after.tickCurrent >= pool.floor.tick &&
          after.tickCurrent < pool.top.tick;
        expect(after.activeLiquidity).toBe(inside ? pool.liquidity : 0n);
        // The SOL in the range moved by exactly what was traded, to within
        // the rounding of a trade against the trader.
        const before = positionLamports(pool);
        const now = positionLamports(after);
        if (buy) expect(now - before <= amount - quote.feeLamports).toBe(true);
        else
          expect(before - now >= quote.amountOut + quote.feeLamports).toBe(
            true
          );
      }),
      propertyOptions(500)
    );
  });
});
