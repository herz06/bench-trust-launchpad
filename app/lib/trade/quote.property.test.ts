/**
 * Property tests of the trade quote (quote.ts) over the pools the program's
 * own test recorded and those pools moved to every size and price
 * (test-pools.ts). quote.test.ts holds the quote to the program trade by
 * trade; here what must hold for any pool and any amount:
 * - against the exact curve, in rationals: a trader never receives more
 *   than the constant-product curve gives, nor pays a smaller fee than the
 *   schedule's;
 * - the fee is docs/fee-schedule.md's formula at the price before the trade;
 * - more in never brings less out; a trade split in two never brings more
 *   than the whole, where both halves pay the same fee; a round trip never
 *   pays;
 * - the most one sale can be filled for is exactly the boundary of what is
 *   quoted;
 * - the minimum a trade is sent with is the least whole amount within the
 *   slippage;
 * - the pull's price drop (a sale that stops at the minimum) fills as an
 *   ordinary sale short of the minimum, lands exactly on it otherwise, and
 *   never brings less for more.
 * No network:
 *   bun test --conditions=react-server app/lib/trade/quote.property.test.ts
 */
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import type { DammPool } from "../damm-pool";
import { propertyOptions } from "../property-testing";
import {
  DEFAULT_SLIPPAGE_BPS,
  FEE_DENOMINATOR,
  MAX_SLIPPAGE_BPS,
  MIN_SLIPPAGE_BPS,
  SLIPPAGE_PRESETS_BPS,
  feeNumerator,
  maxSellTokens,
  minimumOut,
  quoteBuy,
  quoteSell,
  quoteSellDown,
} from "./quote";
import { movedPoolArb, poolArb, recordedPoolArb } from "./test-pools";

const U64_MAX = (1n << 64n) - 1n;
const Q128 = 1n << 128n;

/** Lamports or base units of every size a token account can hold. */
const amountArb = fc.oneof(
  fc.bigInt({ min: 1n, max: 1_000_000n }),
  fc.bigInt({ min: 1n, max: 10n ** 12n }),
  fc.bigInt({ min: 1n, max: U64_MAX }),
  fc.constant(U64_MAX)
);

/**
 * A pool someone can sell into, with an amount of tokens up to the most it
 * pays for, of every size: most random amounts are more than a pool can pay
 * for, and would test refusals only.
 */
const saleArb = (pools: fc.Arbitrary<DammPool>) =>
  pools
    .map((pool) => ({ pool, most: maxSellTokens(pool) }))
    .filter(({ most }) => most > 0n)
    .chain(({ pool, most }) =>
      fc.tuple(
        fc.constant(pool),
        fc.oneof(
          fc.bigInt({ min: 1n, max: most < 1_000_000n ? most : 1_000_000n }),
          fc.bigInt({ min: 1n, max: most }),
          fc.constant(most)
        )
      )
    );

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

/**
 * Two buys a pool takes one after the other, each whole and each enough for
 * a base unit: the first within the fee step the pool's price is in, so both
 * pay the same fee (docs/fee-schedule.md, section 1), the second within
 * what is left of the range. Random pairs of amounts are mostly more than
 * a pool takes, or a first buy that changes the fee.
 */
const twoBuysArb = movedPoolArb.chain((pool) => {
  const { liquidity, sqrtPrice, initSqrtPrice, fee } = pool;
  /** Lamports, the fee aside, that move the price up to `to`. */
  const lamportsTo = (to: bigint) => ((to - sqrtPrice) * liquidity) >> 128n;
  const step = BigInt(fee.sqrtPriceStepBps);
  const passed =
    sqrtPrice > initSqrtPrice
      ? ((sqrtPrice - initSqrtPrice) * 10_000n) / (initSqrtPrice * step)
      : 0n;
  const nextStep =
    passed < BigInt(fee.numberOfPeriod)
      ? initSqrtPrice +
        ((passed + 1n) * initSqrtPrice * step + 9_999n) / 10_000n
      : pool.sqrtMaxPrice;
  const room = least(lamportsTo(pool.sqrtMaxPrice), U64_MAX);
  // About what one base unit costs at this price, twice over for the fee.
  const unit = 2n * ((sqrtPrice * sqrtPrice) >> 128n) + 2n;
  return upTo(least(lamportsTo(nextStep) - 1n, room / 2n) - unit).chain(
    (first) =>
      fc.tuple(
        fc.constant(pool),
        fc.constant(first + unit),
        upTo(room - first - 2n * unit).map((second) => second + unit)
      )
  );
});

/**
 * The fee at a pool's price by docs/fee-schedule.md, section 1:
 * `passed_period = (current - initial) * 10,000 / (initial * step_bps)`,
 * the cliff fee less `passed_period` reductions, at most `number_of_period`
 * of them; the cliff fee at or below the start.
 */
function scheduleFee(pool: DammPool): bigint {
  const { fee, sqrtPrice, initSqrtPrice } = pool;
  if (sqrtPrice <= initSqrtPrice) return fee.cliffFeeNumerator;
  const passed =
    ((sqrtPrice - initSqrtPrice) * 10_000n) /
    (initSqrtPrice * BigInt(fee.sqrtPriceStepBps));
  const steps =
    passed < BigInt(fee.numberOfPeriod) ? passed : BigInt(fee.numberOfPeriod);
  return fee.cliffFeeNumerator - steps * fee.reductionFactor;
}

describe("the fee (feeNumerator)", () => {
  /**
   * A pool whose schedule starts above the range's minimum, at up to a
   * hundred times it, the price anywhere from the minimum up. No Bench pool
   * starts above its minimum; the fee still counts from where the schedule
   * starts (DAMM v2's own rule, quote.ts).
   */
  const startedAboveArb = fc
    .record({
      pool: poolArb,
      start: fc.integer({ min: 1, max: 100 }),
      price: fc.bigInt({ min: 0n, max: 1n << 72n }),
    })
    .map(({ pool, start, price }) => ({
      ...pool,
      initSqrtPrice: pool.sqrtMinPrice * BigInt(start),
      sqrtPrice: pool.sqrtMinPrice + price,
    }));

  test("is the schedule's formula at the pool's price, between the floor and the cliff, and never rises with the price", () => {
    fc.assert(
      fc.property(
        fc.oneof(poolArb, startedAboveArb),
        fc.bigInt({ min: 0n, max: 1n << 72n }),
        (pool, more) => {
          const fee = feeNumerator(pool);
          expect(fee).toBe(scheduleFee(pool));
          const floor =
            pool.fee.cliffFeeNumerator -
            BigInt(pool.fee.numberOfPeriod) * pool.fee.reductionFactor;
          expect(fee <= pool.fee.cliffFeeNumerator && fee >= floor).toBe(true);
          const higher = { ...pool, sqrtPrice: pool.sqrtPrice + more };
          expect(feeNumerator(higher) <= fee).toBe(true);
        }
      ),
      propertyOptions(400)
    );
  });
});

describe("a buy (quoteBuy)", () => {
  test("pays at least the schedule's fee and receives no more than the exact curve gives for the rest", () => {
    fc.assert(
      fc.property(poolArb, amountArb, (pool, lamports) => {
        const quote = quoteBuy(pool, lamports);
        if (!quote) return;
        const { liquidity: L, sqrtPrice: P } = pool;
        const fee = scheduleFee(pool);
        expect(quote.amountIn).toBe(lamports);
        expect(quote.feeNumerator).toBe(fee);
        // The fee is the schedule's share of what is paid, rounded up: at
        // least that share, and less than a lamport more.
        expect(quote.feeLamports * FEE_DENOMINATOR >= lamports * fee).toBe(
          true
        );
        expect(
          (quote.feeLamports - 1n) * FEE_DENOMINATOR < lamports * fee
        ).toBe(true);
        // What is left moves the price up the curve: exactly it would end
        // at P + net * 2^128 / L, and bring L * (next - P) / (P * next)
        // base units. A buy is never filled above that.
        const net = lamports - quote.feeLamports;
        expect(quote.nextSqrtPrice > P).toBe(true);
        expect(quote.nextSqrtPrice <= pool.sqrtMaxPrice).toBe(true);
        expect((quote.nextSqrtPrice - P) * L <= net * Q128).toBe(true);
        // out <= L * (exactNext - P) / (P * exactNext), exactNext = (P*L + net*2^128) / L
        expect(
          quote.amountOut * P * (P * L + net * Q128) <= L * net * Q128
        ).toBe(true);
        expect(quote.amountOut > 0n && quote.amountOut <= U64_MAX).toBe(true);
      }),
      propertyOptions(500)
    );
  });

  test("more SOL never buys fewer tokens", () => {
    fc.assert(
      fc.property(poolArb, amountArb, amountArb, (pool, a, b) => {
        const [less, more] = a <= b ? [a, b] : [b, a];
        const small = quoteBuy(pool, less);
        const large = quoteBuy(pool, more);
        if (small && large)
          expect(large.amountOut >= small.amountOut).toBe(true);
        // A buy the pool can't take past its range: no larger one either.
        if (!small && pool.poolStatus === 0 && pool.liquidity > 0n) {
          const left =
            less -
            (less * scheduleFee(pool) + FEE_DENOMINATOR - 1n) / FEE_DENOMINATOR;
          const end = pool.sqrtPrice + (left * Q128) / pool.liquidity;
          if (end > pool.sqrtMaxPrice) expect(large).toBeNull();
        }
      }),
      propertyOptions(400)
    );
  });

  test("two buys in a row never bring more tokens than one buy of both, where both pay the same fee", () => {
    fc.assert(
      fc.property(
        fc.oneof(fc.tuple(movedPoolArb, amountArb, amountArb), twoBuysArb),
        ([pool, first, second]) => {
          const one = quoteBuy(pool, first);
          if (!one) return;
          const after = { ...pool, sqrtPrice: one.nextSqrtPrice };
          const two = quoteBuy(after, second);
          const both = quoteBuy(pool, first + second);
          if (!two || !both || feeNumerator(after) !== feeNumerator(pool))
            return;
          expect(one.amountOut + two.amountOut <= both.amountOut).toBe(true);
          // And the price ends no higher than the one buy leaves it.
          expect(two.nextSqrtPrice <= both.nextSqrtPrice).toBe(true);
        }
      ),
      propertyOptions(400)
    );
  });
});

describe("a sale (quoteSell)", () => {
  test("is paid no more than the exact curve gives, and pays at least the schedule's fee out of it", () => {
    fc.assert(
      fc.property(
        fc.oneof(saleArb(poolArb), fc.tuple(poolArb, amountArb)),
        ([pool, tokens]) => {
          const quote = quoteSell(pool, tokens);
          if (!quote) return;
          const { liquidity: L, sqrtPrice: P } = pool;
          const fee = scheduleFee(pool);
          expect(quote.amountIn).toBe(tokens);
          expect(quote.feeNumerator).toBe(fee);
          // Exactly the price would fall to L * P / (L + tokens * P): it ends
          // no lower, and not below the range's minimum.
          expect(quote.nextSqrtPrice * (L + tokens * P) >= L * P).toBe(true);
          expect(quote.nextSqrtPrice < P).toBe(true);
          expect(quote.nextSqrtPrice >= pool.sqrtMinPrice).toBe(true);
          // What the pool pays, the fee included: no more than
          // L * (P - exactNext) / 2^128 = L * tokens * P^2 / ((L + tokens * P) * 2^128).
          const paid = quote.amountOut + quote.feeLamports;
          expect(paid * (L + tokens * P) * Q128 <= L * tokens * P * P).toBe(
            true
          );
          // The fee: the schedule's share of that, rounded up.
          expect(quote.feeLamports * FEE_DENOMINATOR >= paid * fee).toBe(true);
          expect((quote.feeLamports - 1n) * FEE_DENOMINATOR < paid * fee).toBe(
            true
          );
          expect(quote.amountOut > 0n && paid <= U64_MAX).toBe(true);
        }
      ),
      propertyOptions(500)
    );
  });

  test("more tokens never bring less SOL", () => {
    fc.assert(
      fc.property(saleArb(poolArb), amountArb, ([pool, a], b) => {
        const [less, more] = a <= b ? [a, b] : [b, a];
        const small = quoteSell(pool, less);
        const large = quoteSell(pool, more);
        if (small && large)
          expect(large.amountOut >= small.amountOut).toBe(true);
        // What the most brings is the most any sale brings.
        const all = quoteSell(pool, maxSellTokens(pool))!;
        if (small) expect(all.amountOut >= small.amountOut).toBe(true);
      }),
      propertyOptions(400)
    );
  });

  test("two sales in a row never bring more than one sale of both, where both pay the same fee", () => {
    fc.assert(
      fc.property(
        saleArb(movedPoolArb),
        fc.integer({ min: 1, max: 999 }),
        ([pool, tokens], share) => {
          // The same tokens, sold in two parts.
          const first = (tokens * BigInt(share)) / 1_000n;
          const second = tokens - first;
          if (first === 0n || second === 0n) return;
          const one = quoteSell(pool, first);
          if (!one) return;
          const after = { ...pool, sqrtPrice: one.nextSqrtPrice };
          const two = quoteSell(after, second);
          const both = quoteSell(pool, tokens);
          expect(both).not.toBeNull();
          if (!two || feeNumerator(after) !== feeNumerator(pool)) return;
          expect(one.amountOut + two.amountOut <= both!.amountOut).toBe(true);
          expect(two.nextSqrtPrice >= both!.nextSqrtPrice).toBe(true);
        }
      ),
      propertyOptions(400)
    );
  });

  test("buying and selling straight back never pays, and leaves the price no lower", () => {
    fc.assert(
      fc.property(poolArb, amountArb, (pool, lamports) => {
        const buy = quoteBuy(pool, lamports);
        if (!buy) return;
        const after = { ...pool, sqrtPrice: buy.nextSqrtPrice };
        const back = quoteSell(after, buy.amountOut);
        if (!back) return;
        expect(
          back.amountOut + back.feeLamports + buy.feeLamports
        ).toBeLessThanOrEqual(lamports);
        expect(back.nextSqrtPrice >= pool.sqrtPrice).toBe(true);
      }),
      propertyOptions(400)
    );
  });
});

describe("what no pool takes", () => {
  test("a disabled pool, an empty one, nothing, and more than a token account holds are no quote", () => {
    fc.assert(
      fc.property(
        recordedPoolArb,
        amountArb,
        fc.bigInt({ min: 1n, max: U64_MAX }),
        (pool, amount, beyond) => {
          for (const quote of [quoteBuy, quoteSell]) {
            expect(quote({ ...pool, poolStatus: 1 }, amount)).toBeNull();
            expect(quote({ ...pool, liquidity: 0n }, amount)).toBeNull();
            expect(quote(pool, 0n)).toBeNull();
            expect(quote(pool, -amount)).toBeNull();
            expect(quote(pool, U64_MAX + beyond)).toBeNull();
          }
          expect(maxSellTokens({ ...pool, poolStatus: 1 })).toBe(0n);
          expect(maxSellTokens({ ...pool, liquidity: 0n })).toBe(0n);
        }
      ),
      propertyOptions(200)
    );
  });

  test("any amount a token account holds is quoted on an enabled pool, unless the curve says why not", () => {
    fc.assert(
      fc.property(movedPoolArb, amountArb, (pool, lamports) => {
        const quote = quoteBuy(pool, lamports);
        if (quote) return;
        // Then the fee leaves nothing, or what is left moves the price past
        // the range's top, or brings no whole base unit.
        const fee =
          (lamports * scheduleFee(pool) + FEE_DENOMINATOR - 1n) /
          FEE_DENOMINATOR;
        const net = lamports - fee;
        const end = pool.sqrtPrice + (net * Q128) / pool.liquidity;
        const exactOut =
          end === pool.sqrtPrice
            ? 0n
            : (pool.liquidity * (end - pool.sqrtPrice)) /
              (pool.sqrtPrice * end);
        expect(net <= 0n || end > pool.sqrtMaxPrice || exactOut === 0n).toBe(
          true
        );
      }),
      propertyOptions(400)
    );
  });
});

describe("the most one sale can be filled for (maxSellTokens)", () => {
  test("is quoted, one base unit more isn't, and no larger sale is", () => {
    fc.assert(
      fc.property(poolArb, amountArb, (pool, beyond) => {
        const most = maxSellTokens(pool);
        expect(most >= 0n && most <= U64_MAX).toBe(true);
        expect(quoteSell(pool, most + 1n)).toBeNull();
        expect(quoteSell(pool, most + beyond)).toBeNull();
        if (most > 0n) expect(quoteSell(pool, most)).not.toBeNull();
      }),
      propertyOptions(500)
    );
  });

  test("every smaller sale ends at or above the range's minimum; where it is 0, no sale of any size brings anything", () => {
    fc.assert(
      fc.property(
        fc.oneof(saleArb(poolArb), fc.tuple(poolArb, amountArb)),
        ([pool, tokens]) => {
          const most = maxSellTokens(pool);
          const quote = quoteSell(pool, tokens);
          if (most === 0n) {
            expect(quote).toBeNull();
            return;
          }
          if (tokens <= most) {
            // Filled, or filled for nothing (too few tokens for a lamport):
            // never refused for its range.
            const { liquidity: L, sqrtPrice: P } = pool;
            const next = (L * P + (L + tokens * P) - 1n) / (L + tokens * P);
            expect(next >= pool.sqrtMinPrice).toBe(true);
            if (!quote) {
              const paid = (L * (P - next)) >> 128n;
              const fee =
                (paid * scheduleFee(pool) + FEE_DENOMINATOR - 1n) /
                FEE_DENOMINATOR;
              expect(paid - fee).toBe(0n);
            }
          } else expect(quote).toBeNull();
        }
      ),
      propertyOptions(500)
    );
  });
});

describe("a sale that ends exactly at the range's minimum", () => {
  test("is quoted, and is the most one sale can be filled for", () => {
    // At a price of c times the minimum with liquidity a * price *
    // (minimum - 1), a sale of a * ((c - 1) * minimum + 1) base units takes
    // the price to exactly minimum - 1: refused. One base unit fewer ends
    // above minimum - 1, which rounds up to the minimum itself.
    fc.assert(
      fc.property(
        recordedPoolArb,
        fc.integer({ min: 1, max: 4 }),
        fc.integer({ min: 2, max: 4 }),
        (base, a, c) => {
          const minimum = base.sqrtMinPrice;
          const price = BigInt(c) * minimum;
          const pool = {
            ...base,
            poolStatus: 0,
            sqrtPrice: price,
            liquidity: BigInt(a) * price * (minimum - 1n),
          };
          const refused = BigInt(a) * (BigInt(c - 1) * minimum + 1n);
          // Within what one sale can carry and be paid.
          fc.pre(refused <= U64_MAX);
          fc.pre((pool.liquidity * (price - minimum)) >> 128n <= U64_MAX);
          expect(quoteSell(pool, refused)).toBeNull();
          expect(quoteSell(pool, refused - 1n)?.nextSqrtPrice).toBe(minimum);
          expect(maxSellTokens(pool)).toBe(refused - 1n);
        }
      ),
      propertyOptions(200)
    );
  });
});

describe("the least a trade may bring (minimumOut)", () => {
  test("the least whole amount within the slippage of the quote, and never nothing for a quote of something", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.bigInt({ min: 0n, max: 100_000n }),
          fc.bigInt({ min: 0n, max: U64_MAX })
        ),
        fc.oneof(
          fc.constant(DEFAULT_SLIPPAGE_BPS),
          fc.constantFrom(MIN_SLIPPAGE_BPS, MAX_SLIPPAGE_BPS),
          fc.constantFrom(...SLIPPAGE_PRESETS_BPS),
          fc.bigInt({ min: MIN_SLIPPAGE_BPS, max: MAX_SLIPPAGE_BPS })
        ),
        (out, slippage) => {
          const least = minimumOut(out, slippage);
          expect(least <= out).toBe(true);
          expect(least * 10_000n >= out * (10_000n - slippage)).toBe(true);
          if (least > 0n)
            expect((least - 1n) * 10_000n < out * (10_000n - slippage)).toBe(
              true
            );
          if (out >= 1n) expect(least >= 1n).toBe(true);
          // The default is the 2.5% the docs set until the user decides.
          if (slippage === DEFAULT_SLIPPAGE_BPS)
            expect(minimumOut(out)).toBe(least);
          // More slippage never asks for more.
          if (slippage < MAX_SLIPPAGE_BPS)
            expect(minimumOut(out, slippage + 1n) <= least).toBe(true);
        }
      ),
      propertyOptions(500)
    );
  });

  test("no slippage outside 0.1% to 25%, and no negative amount", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: U64_MAX }),
        fc.oneof(
          fc.bigInt({ min: MAX_SLIPPAGE_BPS + 1n, max: 1n << 20n }),
          fc.bigInt({ min: -(1n << 20n), max: MIN_SLIPPAGE_BPS - 1n })
        ),
        (out, slippage) => {
          expect(() => minimumOut(out, slippage)).toThrow(
            "between 0.1% and 25%"
          );
          expect(() => minimumOut(-out - 1n)).toThrow("can't be negative");
        }
      ),
      propertyOptions(200)
    );
  });
});

describe("the pull's price drop (quoteSellDown)", () => {
  /** The tokens that take the pool to its minimum, rounded up as DAMM v2 does. */
  const toMinimum = (pool: DammPool) =>
    (pool.liquidity * (pool.sqrtPrice - pool.sqrtMinPrice) +
      pool.sqrtMinPrice * pool.sqrtPrice -
      1n) /
    (pool.sqrtMinPrice * pool.sqrtPrice);
  /** An enabled pool with liquidity, above its minimum. */
  const dropPoolArb = movedPoolArb.filter(
    (pool) => pool.liquidity > 0n && pool.sqrtPrice > pool.sqrtMinPrice
  );
  /** A share of the way to the minimum, in parts of 10^6 (up to twice it). */
  const shareArb = fc.bigInt({ min: 1n, max: 2_000_000n });

  test("short of the minimum it fills as an ordinary sale of the same tokens", () => {
    fc.assert(
      fc.property(dropPoolArb, shareArb, (pool, share) => {
        const need = toMinimum(pool);
        const offered = (need * share) / 1_000_000n;
        if (offered === 0n || offered >= need) return;
        const drop = quoteSellDown(pool, offered)!;
        expect(drop.reachesMinimum).toBe(false);
        expect(drop.tokensSold).toBe(offered);
        expect(drop.nextSqrtPrice > pool.sqrtMinPrice).toBe(true);
        const sale = quoteSell(pool, offered);
        if (sale) {
          expect(drop.amountOut).toBe(sale.amountOut);
          expect(drop.feeLamports).toBe(sale.feeLamports);
          expect(drop.nextSqrtPrice).toBe(sale.nextSqrtPrice);
        }
      }),
      propertyOptions(400)
    );
  });

  test("an offer of what the minimum takes, or more, lands on it, sells only that and brings the curve's SOL less the fee", () => {
    fc.assert(
      fc.property(
        dropPoolArb,
        fc.bigInt({ min: 0n, max: 1n << 40n }),
        (pool, extra) => {
          const need = toMinimum(pool);
          const drop = quoteSellDown(pool, need + extra)!;
          expect(drop.reachesMinimum).toBe(true);
          expect(drop.nextSqrtPrice).toBe(pool.sqrtMinPrice);
          expect(drop.tokensSold).toBe(need);
          const paid =
            (pool.liquidity * (pool.sqrtPrice - pool.sqrtMinPrice)) / Q128;
          const fee =
            (paid * feeNumerator(pool) + FEE_DENOMINATOR - 1n) /
            FEE_DENOMINATOR;
          expect(drop.feeLamports).toBe(fee);
          expect(drop.amountOut).toBe(paid - fee);
          // One token less doesn't get there.
          if (need > 1n)
            expect(quoteSellDown(pool, need - 1n)!.reachesMinimum).toBe(false);
        }
      ),
      propertyOptions(400)
    );
  });

  test("more offered never brings less SOL", () => {
    fc.assert(
      fc.property(dropPoolArb, shareArb, shareArb, (pool, a, b) => {
        const need = toMinimum(pool);
        const [less, more] = (a <= b ? [a, b] : [b, a]).map(
          (share) => (need * share) / 1_000_000n
        );
        if (less === 0n) return;
        expect(
          quoteSellDown(pool, more)!.amountOut >=
            quoteSellDown(pool, less)!.amountOut
        ).toBe(true);
      }),
      propertyOptions(400)
    );
  });

  test("nothing sold for nothing offered, at the minimum, or in a disabled pool", () => {
    fc.assert(
      fc.property(dropPoolArb, (pool) => {
        expect(quoteSellDown(pool, 0n)).toBeNull();
        expect(
          quoteSellDown({ ...pool, sqrtPrice: pool.sqrtMinPrice }, 1n << 50n)
        ).toBeNull();
        expect(quoteSellDown({ ...pool, poolStatus: 1 }, 1n << 50n)).toBeNull();
      }),
      propertyOptions(100)
    );
  });
});
