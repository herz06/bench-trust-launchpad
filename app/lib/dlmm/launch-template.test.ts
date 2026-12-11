/**
 * Bench's template on DLMM Pro's grid, against Meteora's SDK: for every
 * starting market cap and tick spacing of the vectors, each number comes
 * out as spike/scripts/22-dlmm-vectors.ts got it from the SDK's own
 * functions (sdk-parity.vectors.json; the program's port is held to the
 * same numbers in anchor/programs/bench/tests/fixtures/
 * dlmm_math.vectors.json). And the trusted sale's buy is what the SDK
 * quotes on a pool as launched. No network:
 *   bun test --conditions=react-server app/lib/dlmm
 */
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import program from "../../../anchor/programs/bench/tests/fixtures/dlmm_math.vectors.json";
import { LAUNCH_GUARD_TOKENS } from "../../generated/bench";
import {
  FEE_FLOOR_MARKET_CAP,
  TOTAL_SUPPLY,
  isqrt,
  presaleFee,
} from "../launch-template";
import { propertyOptions } from "../property-testing";
import { schedulerFeeNumerator } from "./fee";
import {
  benchFeeStep,
  dlmmLaunchTemplate,
  dlmmOpeningSqrtPrice,
  dlmmPresaleTokens,
  dlmmRangeTemplate,
  dlmmTokensLiquidity,
  isDlmmLaunchLiquidity,
  type DlmmLaunchTemplate,
} from "./launch-template";
import { MAX_TICK, MIN_TICK } from "./program";
import { quoteBuy } from "./quote";
import { VECTORS, poolNamed, stateNamed } from "./test-pools";
import {
  inPoolBitmap,
  isUsableTick,
  sqrtPriceAtTick,
  topUsableTick,
} from "./ticks";

const SOL = 1_000_000_000n;
const U64_MAX = (1n << 64n) - 1n;

/** The template as the vectors write one. */
const plain = (template: DlmmLaunchTemplate) => ({
  startingMarketCap: template.startingMarketCap.toString(),
  tickSpacing: template.tickSpacing,
  exactTick: template.exactTick,
  floorTick: template.floorTick,
  floorSqrtPrice: template.floorSqrtPrice.toString(),
  topTick: template.topTick,
  topSqrtPrice: template.topSqrtPrice.toString(),
  snappedStartingMarketCap: template.snappedStartingMarketCap.toString(),
  targetIncreaseBps: template.targetIncreaseBps.toString(),
  feeSqrtPriceStepBps: template.feeSqrtPriceStepBps,
  launchLiquidity: template.launchLiquidity.toString(),
  floorTickArrayIndex: template.floorTickArrayIndex,
  topTickArrayIndex: template.topTickArrayIndex,
});

describe("the template, as worked out from Meteora's SDK", () => {
  test("every template of the vectors", () => {
    for (const vector of VECTORS.templates) {
      const template = dlmmLaunchTemplate(
        BigInt(vector.startingMarketCap),
        vector.tickSpacing
      );
      expect({ note: vector.note, ...plain(template) }).toMatchObject({
        note: vector.note,
        ...plain({
          ...template,
          exactTick: vector.exactTick,
          floorTick: vector.floorTick,
          floorSqrtPrice: BigInt(vector.floorSqrtPrice),
          topTick: vector.topTick,
          topSqrtPrice: BigInt(vector.topSqrtPrice),
          snappedStartingMarketCap: BigInt(vector.snappedStartingMarketCap),
          targetIncreaseBps: BigInt(vector.targetIncreaseBps),
          feeSqrtPriceStepBps: vector.feeSqrtPriceStepBps,
          launchLiquidity: BigInt(vector.launchLiquidity),
          floorTickArrayIndex: vector.floorTickArrayIndex,
          topTickArrayIndex: vector.topTickArrayIndex,
        }),
      });
    }
    expect(VECTORS.templates.length).toBeGreaterThan(20);
  });

  test("the program's file carries the same templates", () => {
    expect(program.templates).toEqual(VECTORS.templates);
  });

  test("a pool's numbers follow from its floor tick and spacing alone, as its record keeps them", () => {
    for (const vector of VECTORS.templates) {
      const { startingMarketCap, exactTick, ...range } = dlmmLaunchTemplate(
        BigInt(vector.startingMarketCap),
        vector.tickSpacing
      );
      expect(startingMarketCap).toBe(BigInt(vector.startingMarketCap));
      expect(exactTick).toBe(vector.exactTick);
      expect(dlmmRangeTemplate(vector.floorTick, vector.tickSpacing)).toEqual(
        range
      );
    }
    // A floor the pool can't use is no pool's.
    expect(() => dlmmRangeTemplate(-53_471, 32)).toThrow();
    expect(() => dlmmRangeTemplate(-53_472, 0)).toThrow();
    expect(() => dlmmRangeTemplate(topUsableTick(32), 32)).toThrow();
  });

  test("the planned template: 100 SOL at tick spacing 32", () => {
    expect(plain(dlmmLaunchTemplate(100n * SOL, 32))).toEqual({
      startingMarketCap: "100000000000",
      tickSpacing: 32,
      exactTick: -53_474,
      floorTick: -53_472,
      floorSqrtPrice: "1273057583493198633",
      topTick: 443_616,
      topSqrtPrice: "79147490399132107131205632025",
      // A token starts at 100.017488818 SOL of market cap.
      snappedStartingMarketCap: "100017488818",
      targetIncreaseBps: "621711786060421",
      feeSqrtPriceStepBps: 15_968,
      launchLiquidity: "1449264387631",
      floorTickArrayIndex: -14,
      topTickArrayIndex: 108,
    });
  });

  test("and at tick spacing 64, which must work too", () => {
    expect(plain(dlmmLaunchTemplate(100n * SOL, 64))).toEqual({
      startingMarketCap: "100000000000",
      tickSpacing: 64,
      exactTick: -53_474,
      floorTick: -53_504,
      floorSqrtPrice: "1271022421679601317",
      topTick: 443_584,
      topSqrtPrice: "79020961990526751714314904151",
      snappedStartingMarketCap: "99697960348",
      targetIncreaseBps: "621711786060421",
      feeSqrtPriceStepBps: 15_995,
      // What the real program gave a launch of the whole supply at this
      // floor (spike/results/21-dlmm-pro-program.mainnet-fork.json).
      launchLiquidity: "1446947534429",
      floorTickArrayIndex: -7,
      topTickArrayIndex: 54,
    });
  });

  test("the floor is the nearest usable tick, the lower one where two are as near", () => {
    const floors = new Map(
      VECTORS.templates.map((vector) => [vector.note, vector.floorTick])
    );
    const floor = (note: string) => {
      const found = [...floors].find(([key]) => key.includes(note));
      if (!found) throw new Error(`no template "${note}"`);
      return found[1];
    };
    // Tick spacing 32: -53,488 is half way between -53,504 and -53,472.
    expect(floor("tick -53488 at tick spacing 32")).toBe(-53_504);
    expect(floor("tick -53487 at tick spacing 32")).toBe(-53_472);
    expect(floor("tick -53489 at tick spacing 32")).toBe(-53_504);
    // Tick spacing 64: -53,472 is half way between -53,504 and -53,440.
    expect(floor("tick -53472 at tick spacing 64")).toBe(-53_504);
    expect(floor("tick -53471 at tick spacing 64")).toBe(-53_440);
    // On a usable tick, and one below it.
    expect(floor("tick -53472 at tick spacing 32")).toBe(-53_472);
    expect(floor("tick -53473 at tick spacing 32")).toBe(-53_472);
  });

  test("the vectors' own rule for the floor holds: two tick prices bound the exact price", () => {
    // The program checks a floor this way, without a logarithm.
    for (const vector of VECTORS.templates) {
      const exact = isqrt(
        (BigInt(vector.startingMarketCap) << 128n) / TOTAL_SUPPLY
      );
      expect(BigInt(vector.exactSqrtPrice)).toBe(exact);
      const { floorRule } = vector;
      expect(sqrtPriceAtTick(floorRule.lowestExactTick)).toBe(
        BigInt(floorRule.lowestExactSqrtPrice)
      );
      expect(sqrtPriceAtTick(floorRule.firstTickAbove)).toBe(
        BigInt(floorRule.firstSqrtPriceAbove)
      );
      expect(BigInt(floorRule.lowestExactSqrtPrice) <= exact).toBe(true);
      expect(exact < BigInt(floorRule.firstSqrtPriceAbove)).toBe(true);
      // One spacing up or down, the bounds no longer hold the price.
      const spacing = vector.tickSpacing;
      expect(
        sqrtPriceAtTick(floorRule.lowestExactTick + spacing) <= exact &&
          exact < sqrtPriceAtTick(floorRule.firstTickAbove + spacing)
      ).toBe(false);
      expect(
        sqrtPriceAtTick(floorRule.lowestExactTick - spacing) <= exact &&
          exact < sqrtPriceAtTick(floorRule.firstTickAbove - spacing)
      ).toBe(false);
    }
  });

  test("the exact price is floor(sqrt(M0 / supply) * 2^64), between the exact tick's price and the next", () => {
    for (const sol of [1n, 50n, 100n, 1_000n]) {
      const exact = isqrt(((sol * SOL) << 128n) / TOTAL_SUPPLY);
      for (const spacing of [32, 64]) {
        const template = dlmmLaunchTemplate(sol * SOL, spacing);
        expect(sqrtPriceAtTick(template.exactTick) <= exact).toBe(true);
        expect(sqrtPriceAtTick(template.exactTick + 1) > exact).toBe(true);
      }
    }
  });
});

describe("the fee step", () => {
  test("is the largest that brings the fee to its lowest by 98,240 SOL, counted from the snapped start", () => {
    for (const vector of VECTORS.templates) {
      const step = BigInt(vector.feeSqrtPriceStepBps);
      const snapped = BigInt(vector.snappedStartingMarketCap);
      const limit = FEE_FLOOR_MARKET_CAP * 100_000_000n;
      expect((10_000n + 19n * step) ** 2n * snapped <= limit).toBe(true);
      expect((10_000n + 19n * (step + 1n)) ** 2n * snapped > limit).toBe(true);
      expect(benchFeeStep(BigInt(vector.floorSqrtPrice))).toBe(
        vector.feeSqrtPriceStepBps
      );
    }
  });

  test("with it, the fee is at its lowest at 98,240 SOL of market cap and not long before", () => {
    for (const spacing of [32, 64]) {
      const template = dlmmLaunchTemplate(100n * SOL, spacing);
      const fee = (marketCap: bigint) =>
        schedulerFeeNumerator(
          {
            cliffFeeNumerator: 15_000_000n,
            reductionFactor: 600_000n,
            sqrtPriceStepBps: template.feeSqrtPriceStepBps,
            schedulerExpirationDuration: 0xffff_ffff,
            numberOfPeriod: 19,
          },
          template.floorSqrtPrice,
          isqrt((marketCap << 128n) / TOTAL_SUPPLY)
        );
      expect(fee(98_240n * SOL)).toBe(3_600_000n);
      expect(fee(98_000n * SOL)).toBe(4_200_000n);
      expect(fee(template.snappedStartingMarketCap)).toBe(15_000_000n);
    }
  });

  test("for 100 SOL: 15,968 at tick spacing 32 and 15,995 at 64, each counted from its own snapped start", () => {
    expect(dlmmLaunchTemplate(100n * SOL, 32).feeSqrtPriceStepBps).toBe(15_968);
    expect(dlmmLaunchTemplate(100n * SOL, 64).feeSqrtPriceStepBps).toBe(15_995);
  });

  test("there is none for a start at or above the fee's floor", () => {
    expect(
      benchFeeStep(isqrt(((98_240n * SOL) << 128n) / TOTAL_SUPPLY))
    ).toBeNull();
    expect(benchFeeStep(0n)).toBeNull();
    expect(() => dlmmLaunchTemplate(98_240n * SOL, 32)).toThrow(
      "at or above the fee's floor"
    );
  });
});

describe("the closed pool's target", () => {
  test("is the largest Meteora's own check takes", () => {
    // The script asked the SDK's check of a new pool for the highest
    // target it lets through.
    for (const pool of program.pools) {
      const template = dlmmLaunchTemplate(100n * SOL, pool.tickSpacing);
      expect(template.targetIncreaseBps.toString()).toBe(
        pool.highestTargetTheSdkTakes
      );
      expect(pool.targetIncreaseBps).toBe(pool.highestTargetTheSdkTakes);
    }
    expect(program.pools.map((pool) => pool.tickSpacing)).toEqual([32, 64]);
  });

  test("the starting price times the target is the top's price, to within one basis point of the start", () => {
    for (const vector of VECTORS.templates) {
      const template = dlmmLaunchTemplate(
        BigInt(vector.startingMarketCap),
        vector.tickSpacing
      );
      const reached =
        (template.floorSqrtPrice * template.targetIncreaseBps) / 10_000n;
      expect(reached <= template.topSqrtPrice).toBe(true);
      expect(
        (template.floorSqrtPrice * (template.targetIncreaseBps + 1n)) /
          10_000n >
          template.topSqrtPrice
      ).toBe(true);
      // Far above "one basis point up": only buying the range empty gets
      // there.
      expect(template.targetIncreaseBps > 10_000n).toBe(true);
      expect(template.targetIncreaseBps <= U64_MAX).toBe(true);
    }
  });
});

describe("the launch's guard", () => {
  test("for every template of the vectors: the liquidity its tokens make, and the launch's once the guard has been in the pool and out again", () => {
    // The program keeps 1,000 tokens in the pool between a launch's two
    // steps (LAUNCH_GUARD_TOKENS), then takes them out and puts in what the
    // vault holds. The SDK worked out each step's liquidity and tokens.
    expect(LAUNCH_GUARD_TOKENS).toBe(1_000_000_000n);
    let oneLess = 0;
    for (const vector of VECTORS.templates) {
      const { note } = vector;
      const template = dlmmLaunchTemplate(
        BigInt(vector.startingMarketCap),
        vector.tickSpacing
      );
      expect(dlmmTokensLiquidity(template, TOTAL_SUPPLY)).toBe(
        template.launchLiquidity
      );
      expect({
        note,
        guard: dlmmTokensLiquidity(template, LAUNCH_GUARD_TOKENS),
      }).toEqual({ note, guard: BigInt(vector.guardLiquidity) });
      // DLMM Pro takes no more than the guard for that liquidity, and gives
      // back all of it or one base unit less.
      const tokensIn = BigInt(vector.guardTokensIn);
      const left = tokensIn - BigInt(vector.guardTokensOut);
      expect(tokensIn <= LAUNCH_GUARD_TOKENS).toBe(true);
      expect(left === 0n || left === 1n).toBe(true);
      // What the vault then holds makes the launch's liquidity: the whole
      // supply's, or one unit less.
      const after = dlmmTokensLiquidity(template, TOTAL_SUPPLY - left);
      expect({ note, after }).toEqual({
        note,
        after: BigInt(vector.launchLiquidityAfterGuard),
      });
      const short = template.launchLiquidity - after;
      expect(short === 0n || short === 1n).toBe(true);
      if (short === 1n) oneLess++;
      // The least a launch leaves, when a stranger bought the whole guard
      // in between: the supply's liquidity less the guard's, or one less.
      const least = dlmmTokensLiquidity(
        template,
        TOTAL_SUPPLY - LAUNCH_GUARD_TOKENS
      );
      const missing = template.launchLiquidity - least;
      expect(least <= after).toBe(true);
      expect(
        missing === BigInt(vector.guardLiquidity) ||
          missing === BigInt(vector.guardLiquidity) + 1n
      ).toBe(true);
      // A launch's liquidity is any from the least to the whole supply's,
      // and nothing outside.
      expect(
        [
          least - 1n,
          least,
          after,
          template.launchLiquidity,
          template.launchLiquidity + 1n,
        ].map((liquidity) => isDlmmLaunchLiquidity(template, liquidity))
      ).toEqual([false, true, true, true, false]);
      expect(isDlmmLaunchLiquidity(template, 0n)).toBe(false);
      expect(
        isDlmmLaunchLiquidity(template, BigInt(vector.guardLiquidity))
      ).toBe(false);
    }
    // 1,000 SOL at spacing 64, and 10,000 SOL at either.
    expect(oneLess).toBe(3);
  });

  test("the planned template's: 69,012,589 of liquidity, a 21,000th of the launch's, and nothing lost on its way in and out", () => {
    const template = dlmmLaunchTemplate(100n * SOL, 32);
    expect(dlmmTokensLiquidity(template, LAUNCH_GUARD_TOKENS)).toBe(
      69_012_589n
    );
    expect(TOTAL_SUPPLY / LAUNCH_GUARD_TOKENS).toBe(21_000n);
    // One base unit less in the vault makes the same liquidity here.
    expect(dlmmTokensLiquidity(template, TOTAL_SUPPLY - 1n)).toBe(
      template.launchLiquidity
    );
    // The least a launch of it can leave: 1,449,195,375,042.
    expect(
      dlmmTokensLiquidity(template, TOTAL_SUPPLY - LAUNCH_GUARD_TOKENS)
    ).toBe(template.launchLiquidity - 69_012_589n);
  });

  test("more tokens never make less liquidity, and no tokens make none", () => {
    const template = dlmmLaunchTemplate(100n * SOL, 32);
    expect(dlmmTokensLiquidity(template, 0n)).toBe(0n);
    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: TOTAL_SUPPLY }),
        fc.bigInt({ min: 0n, max: LAUNCH_GUARD_TOKENS }),
        (tokens, more) => {
          expect(
            dlmmTokensLiquidity(template, tokens + more) >=
              dlmmTokensLiquidity(template, tokens)
          ).toBe(true);
        }
      ),
      propertyOptions()
    );
  });
});

describe("the trusted sale's buy", () => {
  test("is what the SDK quotes for it on a pool as launched", () => {
    let count = 0;
    for (const spacing of [32, 64]) {
      const template = dlmmLaunchTemplate(100n * SOL, spacing);
      const state = stateNamed("fresh", spacing);
      expect(state.sdk.positionLiquidity).toBe(
        template.launchLiquidity.toString()
      );
      for (const trade of state.buys) {
        if ("error" in trade) throw new Error("the SDK refused a buy");
        const lamports = BigInt(trade.amountIn);
        expect(dlmmPresaleTokens(template, lamports)).toBe(
          BigInt(trade.outAmount)
        );
        expect(dlmmOpeningSqrtPrice(template, lamports)).toBe(
          BigInt(trade.nextSqrtPrice)
        );
        count++;
      }
    }
    expect(count).toBeGreaterThan(20);
  });

  test("and what the app's own quote gives on that pool", () => {
    for (const spacing of [32, 64]) {
      const template = dlmmLaunchTemplate(100n * SOL, spacing);
      const pool = poolNamed("fresh", spacing);
      fc.assert(
        fc.property(fc.bigInt({ min: 1n, max: U64_MAX }), (lamports) => {
          const quote = quoteBuy(pool, lamports);
          expect(dlmmPresaleTokens(template, lamports)).toBe(
            quote?.amountOut ?? 0n
          );
          if (quote) {
            expect(dlmmOpeningSqrtPrice(template, lamports)).toBe(
              quote.nextSqrtPrice
            );
            expect(quote.feeLamports).toBe(presaleFee(lamports));
          }
        }),
        propertyOptions()
      );
    }
  });

  test("by hand: 10 SOL at the planned template", () => {
    const template = dlmmLaunchTemplate(100n * SOL, 32);
    // 9.85 SOL after the fee buy about 1,882,722.56 tokens, 8.97% of the
    // supply, and lift the market cap from 100.02 SOL to about 120.69:
    // (1 + 9.85 / 100.0175)^2 times the start.
    const net = 10n * SOL - presaleFee(10n * SOL);
    expect(net).toBe(9_850_000_000n);
    const opening =
      template.floorSqrtPrice + (net << 64n) / template.launchLiquidity;
    expect(dlmmOpeningSqrtPrice(template, 10n * SOL)).toBe(opening);
    expect(dlmmPresaleTokens(template, 10n * SOL)).toBe(
      ((template.launchLiquidity << 64n) *
        (opening - template.floorSqrtPrice)) /
        (template.floorSqrtPrice * opening)
    );
    // The same numbers the SDK quoted for that buy.
    expect(dlmmPresaleTokens(template, 10n * SOL)).toBe(1_882_722_561_738n);
    expect(opening).toBe(BigInt(stateNamed("after-10-sol").sdk.sqrtPrice));
    const marketCap = (opening * opening * TOTAL_SUPPLY) >> 128n;
    const start = template.snappedStartingMarketCap;
    const ideal = ((start + net) * (start + net)) / start;
    expect(marketCap / 10_000_000n).toBe(12_068n);
    expect(
      (marketCap > ideal ? marketCap - ideal : ideal - marketCap) < 100n
    ).toBe(true);
    // Nothing bought leaves the price on the floor.
    expect(dlmmPresaleTokens(template, 0n)).toBe(0n);
    expect(dlmmOpeningSqrtPrice(template, 0n)).toBe(template.floorSqrtPrice);
    // The smallest sale there is: 0.001 SOL.
    expect(dlmmPresaleTokens(template, 1_000_000n)).toBe(206_811_793n);
  });

  test("the curve is close to supply * S / (M0 + S) from the snapped start", () => {
    const template = dlmmLaunchTemplate(100n * SOL, 32);
    for (const sol of [1n, 10n, 100n, 1_000n, 10_000n]) {
      const net = sol * SOL - presaleFee(sol * SOL);
      const tokens = dlmmPresaleTokens(template, sol * SOL);
      const ideal =
        (TOTAL_SUPPLY * net) / (template.snappedStartingMarketCap + net);
      const off = tokens > ideal ? tokens - ideal : ideal - tokens;
      // To within a millionth of a percent: the range has a top, and the
      // liquidity is rounded down.
      expect(off * 100_000_000n < tokens).toBe(true);
    }
  });
});

describe("any template", () => {
  // Up to 90,000 SOL: the usable tick nearest a start just below the fee's
  // floor (98,240 SOL) can lie above it, and such a start has no template.
  const m0Arb = fc.oneof(
    fc.bigInt({ min: 1_000_000n, max: 90_000n * SOL }),
    fc.bigInt({ min: 50n * SOL, max: 200n * SOL })
  );
  const spacingArb = fc.constantFrom(1, 7, 16, 32, 64, 100, 128, 256);

  test("the floor is a usable tick within half a spacing of the exact tick, the top the highest", () => {
    fc.assert(
      fc.property(m0Arb, spacingArb, (m0, spacing) => {
        const template = dlmmLaunchTemplate(m0, spacing);
        expect(isUsableTick(template.floorTick, spacing)).toBe(true);
        expect(isUsableTick(template.topTick, spacing)).toBe(true);
        expect(template.topTick + spacing > MAX_TICK).toBe(true);
        expect(template.floorTick > MIN_TICK).toBe(true);
        const distance = template.exactTick - template.floorTick;
        // No usable tick is nearer; of two as near, it is the lower.
        expect(distance * 2 <= spacing).toBe(true);
        expect(distance * 2 > -spacing).toBe(true);
        expect(template.floorSqrtPrice).toBe(
          sqrtPriceAtTick(template.floorTick)
        );
        expect(template.topSqrtPrice).toBe(sqrtPriceAtTick(template.topTick));
        // The snapped start is within half a spacing's worth of price of
        // the one asked for: 0.01% a tick.
        const off =
          template.snappedStartingMarketCap > m0
            ? template.snappedStartingMarketCap - m0
            : m0 - template.snappedStartingMarketCap;
        expect(off * 10_000n <= m0 * BigInt(spacing + 2)).toBe(true);
      }),
      propertyOptions()
    );
  });

  test("the whole supply fits the liquidity, and no more than a few base units are left over", () => {
    fc.assert(
      fc.property(m0Arb, spacingArb, (m0, spacing) => {
        const t = dlmmLaunchTemplate(m0, spacing);
        // The tokens the range holds on the floor, as a removal pays them
        // out.
        const held =
          ((t.launchLiquidity << 64n) * (t.topSqrtPrice - t.floorSqrtPrice)) /
          (t.floorSqrtPrice * t.topSqrtPrice);
        expect(held <= TOTAL_SUPPLY).toBe(true);
        expect(TOTAL_SUPPLY - held < 1_000_000n).toBe(true);
      }),
      propertyOptions()
    );
  });

  test("with a tick spacing of 7 or more both tick arrays are in the pool's own bitmap", () => {
    fc.assert(
      fc.property(m0Arb, spacingArb, (m0, spacing) => {
        const t = dlmmLaunchTemplate(m0, spacing);
        const inside =
          inPoolBitmap(t.floorTickArrayIndex) &&
          inPoolBitmap(t.topTickArrayIndex);
        expect(inside).toBe(spacing >= 7);
      }),
      propertyOptions()
    );
    // As the vectors say of each of theirs.
    for (const vector of VECTORS.templates)
      expect(
        inPoolBitmap(vector.floorTickArrayIndex) &&
          inPoolBitmap(vector.topTickArrayIndex)
      ).toBe(vector.tickArraysInsidePoolBitmap);
  });

  test("more SOL never buys fewer tokens, nor opens lower", () => {
    fc.assert(
      fc.property(
        m0Arb,
        fc.constantFrom(32, 64),
        fc.bigInt({ min: 0n, max: 100_000n * SOL }),
        fc.bigInt({ min: 0n, max: 100_000n * SOL }),
        (m0, spacing, a, b) => {
          const template = dlmmLaunchTemplate(m0, spacing);
          const [less, more] = a < b ? [a, b] : [b, a];
          expect(
            dlmmPresaleTokens(template, more) >=
              dlmmPresaleTokens(template, less)
          ).toBe(true);
          expect(
            dlmmOpeningSqrtPrice(template, more) >=
              dlmmOpeningSqrtPrice(template, less)
          ).toBe(true);
          expect(dlmmPresaleTokens(template, more) < TOTAL_SUPPLY).toBe(true);
        }
      ),
      propertyOptions()
    );
  });

  test("no market cap that isn't a positive u64, and no tick spacing the program doesn't have", () => {
    for (const m0 of [0n, -1n, U64_MAX + 1n])
      expect(() => dlmmLaunchTemplate(m0, 32)).toThrow("positive u64");
    for (const spacing of [0, 257, 1.5, -32])
      expect(() => dlmmLaunchTemplate(100n * SOL, spacing)).toThrow(
        "tick spacing"
      );
  });
});
