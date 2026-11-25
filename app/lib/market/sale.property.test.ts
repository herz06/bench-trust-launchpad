/**
 * Property tests of where a trusted sale stands and what its launch would
 * open at on DLMM Pro (sale.ts), against docs/creator-withdrawal-model.md,
 * Template: with S the SOL that reaches the position (what is committed
 * less the pool's 1.5%) and M the floor's market cap,
 * - the tokens bought are the docs' formula for a range from the floor to
 *   the top of DLMM Pro's grid, within a hair;
 * - the public opening market cap is `(M + S)^2 / M`, less what the grid's
 *   top takes, within a hair;
 * - nothing committed opens at the starting market cap itself;
 * - more committed never opens lower or buys fewer tokens, and the sale
 *   never buys the whole supply.
 * Exact integer math. No network:
 *   bun test --conditions=react-server app/lib/market/sale.property.test.ts
 */
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { CLOSE_LAPSE, SalePhase } from "../../generated/bench";
import { dlmmLaunchTemplate } from "../dlmm/launch-template";
import { TOTAL_SUPPLY } from "../launch-template";
import { propertyOptions } from "../property-testing";
import { projectedOpening, saleStartingMarketCap, salePhaseOf } from "./sale";

const SOL = 1_000_000_000n;
const U64_MAX = (1n << 64n) - 1n;

/** What a trusted sale can hold: from nothing to what a u64 holds. */
const committedArb = fc.oneof(
  fc.bigInt({ min: 0n, max: 10n }),
  fc.bigInt({ min: 0n, max: 10n * SOL }),
  fc.bigInt({ min: 0n, max: 100_000n * SOL }),
  fc.bigInt({ min: 0n, max: U64_MAX })
);

/** What reaches the position: what is committed less 1.5%, the fee rounded up. */
const reaching = (committed: bigint) =>
  committed - (committed * 15n + 999n) / 1_000n;

/** A tick spacing DLMM Pro takes, Bench's 32 most often. */
const spacingArb = fc.oneof(
  fc.constant(32),
  fc.constantFrom(1, 16, 64, 128, 256)
);

/**
 * A starting market cap and a tick spacing that make a DLMM Pro template:
 * the cap from 0.001 SOL to just below the fee's floor.
 */
const dlmmStartArb = fc
  .tuple(
    fc.oneof(
      fc.constant(100n * SOL),
      fc.bigInt({ min: 1_000_000n, max: 1_000n * SOL }),
      fc.bigInt({ min: 1_000_000n, max: 98_000n * SOL })
    ),
    spacingArb
  )
  .filter(([m0, spacing]) => {
    try {
      dlmmLaunchTemplate(m0, spacing);
      return true;
    } catch {
      return false;
    }
  });

/**
 * On DLMM Pro the range runs from the floor, the grid price nearest M0, to
 * the top of the grid, and M is the market cap at that floor: with f and t
 * the floor's and the top's sqrt prices (Q64.64), M = f^2 * supply / 2^128.
 * The docs' formulas then hold from M, for a range with a top at t: the
 * tokens are `supply * S / (M + S * (1 - f / t))` and the market cap
 * `(M + S * (1 - f / t))^2 / M`. Here as exact fractions, `num / den`.
 */
function dlmmCurve(m0: bigint, spacing: number, s: bigint) {
  const template = dlmmLaunchTemplate(m0, spacing);
  const f = template.floorSqrtPrice;
  const t = template.topSqrtPrice;
  const a = f * f * TOTAL_SUPPLY; // M * 2^128
  // (M + S * (1 - f / t)) * 2^128 * t
  const n = a * t + (s << 128n) * (t - f);
  return {
    tokens: { num: TOTAL_SUPPLY * (s << 128n) * t, den: n },
    marketCap: { num: n * n, den: t * t * (a << 128n) },
    // (M + S)^2 / M, for a range without a top.
    noTop: {
      num: (a + (s << 128n)) * (a + (s << 128n)),
      den: a << 128n,
    },
    // The integers the program rounds to: the liquidity of the whole
    // supply, and the price's step above the floor and the price itself.
    liquidity: template.launchLiquidity,
    step: (s << 64n) / template.launchLiquidity,
    price: f + (s << 64n) / template.launchLiquidity,
  };
}

type Fraction = { num: bigint; den: bigint };

/**
 * How far an integer the program works out may be from the exact fraction
 * of the docs: one part in 10^10, a part in each of `counts` (the integers
 * it rounds to), and two units. Returns the bound on `|value - num / den|`
 * as a fraction over `den * scale`.
 */
function slack({ num, den }: Fraction, counts: readonly bigint[]) {
  let scale = 10n ** 10n;
  for (const count of counts) scale *= count;
  let parts = scale / 10n ** 10n;
  for (const count of counts) parts += scale / count;
  return { scale, bound: num * parts + 2n * den * scale };
}

/** Whether `value` is the fraction but for `slack`. */
function near(value: bigint, fraction: Fraction, counts: readonly bigint[]) {
  const { scale, bound } = slack(fraction, counts);
  const off = value * fraction.den - fraction.num;
  return (off < 0n ? -off : off) * scale <= bound;
}

/** Whether `value` is at most the fraction but for `slack`. */
function atMost(value: bigint, fraction: Fraction, counts: readonly bigint[]) {
  const { scale, bound } = slack(fraction, counts);
  return (value * fraction.den - fraction.num) * scale <= bound;
}

describe("what a launch on DLMM Pro would open at (projectedOpening with a tick spacing)", () => {
  test("the tokens are the docs' formula for a range from the floor to the top of DLMM Pro's grid, within a hair, and never the whole supply", () => {
    fc.assert(
      fc.property(dlmmStartArb, committedArb, ([m0, spacing], committed) => {
        const { tokens } = projectedOpening(m0, committed, spacing);
        const curve = dlmmCurve(m0, spacing, reaching(committed));
        // The integer liquidity and price step the program works with move
        // it a part in each, at the most, from the exact fraction: twice
        // that is allowed.
        const counts =
          curve.step > 0n
            ? [curve.liquidity, curve.liquidity, curve.step, curve.step]
            : [curve.liquidity, curve.liquidity];
        expect(near(tokens, curve.tokens, counts)).toBe(true);
        expect(tokens < TOTAL_SUPPLY).toBe(true);
      }),
      propertyOptions(400)
    );
  });

  test("the market cap is (M + S)^2 / M from the floor's, less what the grid's top takes, within a hair, and never below the start", () => {
    fc.assert(
      fc.property(dlmmStartArb, committedArb, ([m0, spacing], committed) => {
        const { marketCapLamports: cap } = projectedOpening(
          m0,
          committed,
          spacing
        );
        const curve = dlmmCurve(m0, spacing, reaching(committed));
        // A price off by a part in the liquidity and a unit of itself, and
        // squared: twice that again is allowed.
        const counts = [
          curve.liquidity,
          curve.liquidity,
          curve.liquidity,
          curve.liquidity,
          curve.price,
          curve.price,
          curve.price,
          curve.price,
        ];
        expect(near(cap, curve.marketCap, counts)).toBe(true);
        // Never above the curve without a top, but for the rounding.
        expect(atMost(cap, curve.noTop, counts)).toBe(true);
        expect(cap >= saleStartingMarketCap(m0, spacing)).toBe(true);
      }),
      propertyOptions(400)
    );
  });

  test("nothing committed, or too little to leave anything after the fee: the start, the floor's market cap, and no tokens", () => {
    fc.assert(
      fc.property(
        dlmmStartArb,
        fc.constantFrom(0n, 1n),
        ([m0, spacing], committed) => {
          expect(projectedOpening(m0, committed, spacing)).toEqual({
            marketCapLamports: saleStartingMarketCap(m0, spacing),
            tokens: 0n,
          });
        }
      ),
      propertyOptions(100)
    );
  });

  test("more committed never opens lower and never buys fewer tokens", () => {
    fc.assert(
      fc.property(
        dlmmStartArb,
        committedArb,
        fc.oneof(fc.bigInt({ min: 0n, max: 3n }), committedArb),
        ([m0, spacing], committed, more) => {
          const total = committed + more > U64_MAX ? U64_MAX : committed + more;
          const less = projectedOpening(m0, committed, spacing);
          const after = projectedOpening(m0, total, spacing);
          expect(after.marketCapLamports >= less.marketCapLamports).toBe(true);
          expect(after.tokens >= less.tokens).toBe(true);
        }
      ),
      propertyOptions(400)
    );
  });

  test("a negative amount, or a starting market cap or a tick spacing that is no template's, throws", () => {
    fc.assert(
      fc.property(
        dlmmStartArb,
        fc.bigInt({ min: 1n, max: U64_MAX }),
        ([m0, spacing], amount) => {
          expect(() => projectedOpening(m0, -amount, spacing)).toThrow();
          expect(() => projectedOpening(-amount, 1n, spacing)).toThrow();
          expect(() => projectedOpening(0n, amount, spacing)).toThrow();
          expect(() => projectedOpening(m0, amount, 0)).toThrow();
        }
      ),
      propertyOptions(100)
    );
  });
});

describe("where a trusted sale stands (salePhaseOf)", () => {
  const timeArb = fc.bigInt({ min: 0n, max: 4_000_000_000n });

  test("open and live are so whenever anyone looks; closed lapses from the second the 7 days are over; any other phase is closed", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.constantFrom(SalePhase.Open, SalePhase.Closed, SalePhase.Live),
          fc.integer({ min: -3, max: 300 }) as fc.Arbitrary<SalePhase>
        ),
        timeArb,
        fc.oneof(
          timeArb,
          fc.bigInt({ min: -2n, max: 2n }).map((off) => CLOSE_LAPSE + off)
        ),
        (phase, closedAt, after) => {
          const now = closedAt + after;
          const shown = salePhaseOf({ phase, closedAt }, now);
          if (phase === SalePhase.Open) expect(shown).toBe("open");
          else if (phase === SalePhase.Live) expect(shown).toBe("live");
          else if (phase === SalePhase.Closed)
            expect(shown).toBe(
              now >= closedAt + CLOSE_LAPSE ? "lapsed" : "closed"
            );
          else expect(shown).toBe("closed");
        }
      ),
      propertyOptions(400)
    );
  });
});
