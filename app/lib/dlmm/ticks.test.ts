/**
 * The price grid against Meteora's SDK: every tick price, tick of a price,
 * tick array index and list of tick arrays the SDK returned
 * (sdk-parity.vectors.json, written by spike/scripts/22-dlmm-vectors.ts)
 * comes out the same here. Then what must hold on the whole grid. No
 * network:
 *   bun test --conditions=react-server app/lib/dlmm
 */
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import program from "../../../anchor/programs/bench/tests/fixtures/dlmm_math.vectors.json";
import { propertyOptions } from "../property-testing";
import {
  BITMAP_SIZE,
  MAX_SQRT_PRICE,
  MAX_TICK,
  MIN_SQRT_PRICE,
  MIN_TICK,
  TICKS_PER_ARRAY,
} from "./program";
import { VECTORS } from "./test-pools";
import {
  inPoolBitmap,
  isUsableTick,
  sqrtPriceAtTick,
  swapTickArrayIndexes,
  tickArrayBitmapOf,
  tickArrayIndexOf,
  tickArraysInBitmap,
  tickAtSqrtPrice,
  topUsableTick,
} from "./ticks";

const tickArb = fc.integer({ min: MIN_TICK, max: MAX_TICK });
const spacingArb = fc.constantFrom(1, 7, 32, 64, 100, 256);
/** "a b c" as the vectors write a list of tick array indexes. */
const list = (indexes: number[]) => indexes.join(" ");
const indexesOf = (text: string) =>
  text === "" ? [] : text.split(" ").map(Number);

describe("sqrtPriceAtTick", () => {
  test("every tick price of the SDK's", () => {
    for (const { tick, sqrtPrice } of VECTORS.tickPrices)
      expect(`${tick}: ${sqrtPriceAtTick(tick)}`).toBe(`${tick}: ${sqrtPrice}`);
    expect(VECTORS.tickPrices.length).toBeGreaterThan(600);
  });

  test("the vectors hold every bit of a tick, both ends and the template's ticks", () => {
    const ticks = new Set(VECTORS.tickPrices.map((entry) => entry.tick));
    for (const tick of [
      MIN_TICK,
      MIN_TICK + 1,
      -1,
      0,
      1,
      MAX_TICK - 1,
      MAX_TICK,
    ])
      expect(ticks.has(tick)).toBe(true);
    for (let bit = 1; bit <= 18; bit++)
      for (const tick of [
        1 << bit,
        (1 << bit) - 1,
        -(1 << bit),
        1 - (1 << bit),
      ])
        expect(ticks.has(tick)).toBe(true);
    // 100 SOL at tick spacings 32 and 64: the exact tick, the floor, the top.
    for (const tick of [-53_474, -53_472, 443_616, -53_504, 443_584])
      expect(ticks.has(tick)).toBe(true);
  });

  test("the grid's ends are the interface file's lowest and highest price", () => {
    expect(sqrtPriceAtTick(MIN_TICK)).toBe(MIN_SQRT_PRICE);
    expect(sqrtPriceAtTick(MAX_TICK)).toBe(MAX_SQRT_PRICE);
    // Tick 0 is a price of exactly 1.
    expect(sqrtPriceAtTick(0)).toBe(1n << 64n);
  });

  test("the planned floors", () => {
    expect(sqrtPriceAtTick(-53_472)).toBe(1_273_057_583_493_198_633n);
    expect(sqrtPriceAtTick(-53_504)).toBe(1_271_022_421_679_601_317n);
  });

  test("the program's file carries the same ticks and prices", () => {
    expect(program.tickPrices).toEqual(VECTORS.tickPrices);
    expect(program.sdk).toBe(VECTORS.sdk);
    expect(program.interfaceFileSha256).toBe(VECTORS.interfaceFileSha256);
  });

  test("no tick outside the grid, and no half tick", () => {
    for (const tick of [MIN_TICK - 1, MAX_TICK + 1, 0.5, NaN, Infinity])
      expect(() => sqrtPriceAtTick(tick)).toThrow(RangeError);
  });

  test("a higher tick is a higher price, on the whole grid", () => {
    let last = sqrtPriceAtTick(MIN_TICK);
    for (let tick = MIN_TICK + 1; tick <= MAX_TICK; tick++) {
      const price = sqrtPriceAtTick(tick);
      if (price <= last)
        throw new Error(`tick ${tick} isn't above ${tick - 1}`);
      last = price;
    }
  }, 60_000);

  test("each tick is about 0.01% above the one before", () => {
    fc.assert(
      fc.property(fc.integer({ min: MIN_TICK, max: MAX_TICK - 1 }), (tick) => {
        // In price: the sqrt price rises by half that, so the ratio of two
        // neighbours squared is 1.0001 to within the rounding of the
        // lowest prices (33 bits).
        const [low, high] = [sqrtPriceAtTick(tick), sqrtPriceAtTick(tick + 1)];
        const ratio = Number((high * high * 10n ** 12n) / (low * low)) / 1e12;
        expect(Math.abs(ratio - 1.0001)).toBeLessThan(1e-8);
      }),
      propertyOptions()
    );
  });

  test("a tick and its mirror below 0 are inverse prices", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: MAX_TICK }), (tick) => {
        const product = sqrtPriceAtTick(tick) * sqrtPriceAtTick(-tick);
        const one = 1n << 128n;
        const off = product > one ? product - one : one - product;
        // To within the rounding of the smaller of the two: 2^-32.
        expect(off < one >> 31n).toBe(true);
      }),
      propertyOptions()
    );
  });
});

describe("tickAtSqrtPrice", () => {
  test("every tick of a price of the SDK's", () => {
    for (const { sqrtPrice, tick } of VECTORS.priceTicks)
      expect(`${sqrtPrice}: ${tickAtSqrtPrice(BigInt(sqrtPrice))}`).toBe(
        `${sqrtPrice}: ${tick}`
      );
    expect(VECTORS.priceTicks.length).toBeGreaterThan(400);
  });

  test("the vectors hold prices on a tick, one below and one above", () => {
    const prices = new Map(
      VECTORS.priceTicks.map((entry) => [entry.sqrtPrice, entry.tick])
    );
    for (const tick of [-53_472, -53_504, 443_616, 443_584]) {
      const price = sqrtPriceAtTick(tick);
      expect(prices.get(price.toString())).toBe(tick);
      expect(prices.get((price - 1n).toString())).toBe(tick - 1);
      expect(prices.get((price + 1n).toString())).toBe(tick);
    }
    expect(prices.get(MIN_SQRT_PRICE.toString())).toBe(MIN_TICK);
    expect(prices.get(MAX_SQRT_PRICE.toString())).toBe(MAX_TICK);
    expect(prices.get((MAX_SQRT_PRICE - 1n).toString())).toBe(MAX_TICK - 1);
  });

  test("the tick of a tick's own price is that tick, and one below it the tick before", () => {
    fc.assert(
      fc.property(tickArb, (tick) => {
        const price = sqrtPriceAtTick(tick);
        expect(tickAtSqrtPrice(price)).toBe(tick);
        if (tick > MIN_TICK) expect(tickAtSqrtPrice(price - 1n)).toBe(tick - 1);
        if (tick < MAX_TICK)
          expect(tickAtSqrtPrice(sqrtPriceAtTick(tick + 1) - 1n)).toBe(tick);
      }),
      propertyOptions()
    );
  });

  test("the tick of any price is the highest one at or below it", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: MIN_SQRT_PRICE, max: MAX_SQRT_PRICE }),
        fc.integer({ min: 33, max: 96 }),
        (anywhere, bits) => {
          // Of every size: a price cut down to a number of bits.
          const cut = anywhere >> BigInt(96 - bits);
          const price = cut < MIN_SQRT_PRICE ? MIN_SQRT_PRICE : cut;
          const tick = tickAtSqrtPrice(price);
          expect(sqrtPriceAtTick(tick) <= price).toBe(true);
          if (tick < MAX_TICK)
            expect(sqrtPriceAtTick(tick + 1) > price).toBe(true);
        }
      ),
      propertyOptions()
    );
  });

  test("no price outside the grid", () => {
    expect(() => tickAtSqrtPrice(MIN_SQRT_PRICE - 1n)).toThrow(RangeError);
    expect(() => tickAtSqrtPrice(MAX_SQRT_PRICE + 1n)).toThrow(RangeError);
    expect(() => tickAtSqrtPrice(0n)).toThrow(RangeError);
  });
});

describe("tickArrayIndexOf", () => {
  test("every tick array index of the SDK's", () => {
    for (const { tick, tickSpacing, index } of VECTORS.tickArrayIndexes)
      expect(
        `${tick}/${tickSpacing}: ${tickArrayIndexOf(tick, tickSpacing)}`
      ).toBe(`${tick}/${tickSpacing}: ${index}`);
    expect(VECTORS.tickArrayIndexes.length).toBeGreaterThan(300);
  });

  test("and every one of the program's file, which has more tick spacings", () => {
    for (const { tick, tickSpacing, index } of program.tickArrayIndexes)
      expect(tickArrayIndexOf(tick, tickSpacing)).toBe(index);
    expect(program.tickArrayIndexes.length).toBeGreaterThan(
      VECTORS.tickArrayIndexes.length
    );
  });

  test("the planned template's tick arrays", () => {
    expect(tickArrayIndexOf(-53_472, 32)).toBe(-14);
    expect(tickArrayIndexOf(443_616, 32)).toBe(108);
    expect(tickArrayIndexOf(-53_504, 64)).toBe(-7);
    expect(tickArrayIndexOf(443_584, 64)).toBe(54);
  });

  test("an array holds 128 usable ticks, and array 0 begins at tick 0", () => {
    fc.assert(
      fc.property(tickArb, spacingArb, (tick, spacing) => {
        const index = tickArrayIndexOf(tick, spacing);
        const first = index * TICKS_PER_ARRAY * spacing;
        expect(first <= tick).toBe(true);
        expect(tick < first + TICKS_PER_ARRAY * spacing).toBe(true);
        // -0 is 0.
        expect(Object.is(index, -0)).toBe(false);
      }),
      propertyOptions()
    );
    expect(tickArrayIndexOf(0, 64)).toBe(0);
    expect(tickArrayIndexOf(-1, 64)).toBe(-1);
    expect(tickArrayIndexOf(8_191, 64)).toBe(0);
    expect(tickArrayIndexOf(8_192, 64)).toBe(1);
    expect(tickArrayIndexOf(-8_192, 64)).toBe(-1);
    expect(tickArrayIndexOf(-8_193, 64)).toBe(-2);
  });

  test("no tick spacing the program doesn't have", () => {
    for (const spacing of [0, -1, 257, 1.5, NaN])
      expect(() => tickArrayIndexOf(0, spacing)).toThrow(RangeError);
    expect(() => tickArrayIndexOf(0.5, 64)).toThrow(RangeError);
  });

  test("with a tick spacing of 7 or more every usable tick's array is in the pool's own bitmap", () => {
    for (let spacing = 1; spacing <= 256; spacing++) {
      const inside =
        inPoolBitmap(tickArrayIndexOf(MIN_TICK, spacing)) &&
        inPoolBitmap(tickArrayIndexOf(MAX_TICK, spacing));
      expect(`${spacing}: ${inside}`).toBe(`${spacing}: ${spacing >= 7}`);
    }
  });
});

describe("usable ticks", () => {
  test("the top of Bench's range is the highest multiple of the tick spacing", () => {
    expect(topUsableTick(32)).toBe(443_616);
    expect(topUsableTick(64)).toBe(443_584);
    expect(topUsableTick(1)).toBe(MAX_TICK);
    for (const template of VECTORS.templates)
      expect(topUsableTick(template.tickSpacing)).toBe(template.topTick);
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 256 }), (spacing) => {
        const top = topUsableTick(spacing);
        expect(isUsableTick(top, spacing)).toBe(true);
        expect(top + spacing > MAX_TICK).toBe(true);
      }),
      propertyOptions()
    );
  });

  test("a usable tick is a multiple of the tick spacing on the grid", () => {
    expect(isUsableTick(-53_472, 32)).toBe(true);
    expect(isUsableTick(-53_472, 64)).toBe(false);
    expect(isUsableTick(-53_504, 64)).toBe(true);
    expect(isUsableTick(-53_473, 32)).toBe(false);
    expect(isUsableTick(0, 64)).toBe(true);
    expect(isUsableTick(443_648, 64)).toBe(false);
    expect(isUsableTick(-443_648, 64)).toBe(false);
    expect(isUsableTick(32.5, 32)).toBe(false);
    expect(() => isUsableTick(0, 0)).toThrow(RangeError);
  });
});

describe("the tick arrays a swap names", () => {
  test("every walk of the SDK's, over Bench's two arrays and over any", () => {
    for (const walk of VECTORS.bitmapWalks) {
      const pool = {
        tickCurrentId: walk.tickCurrentId,
        tickSpacing: walk.tickSpacing,
        tickArrayBitmap: tickArrayBitmapOf(indexesOf(walk.arraysWithLiquidity)),
      };
      expect(tickArrayIndexOf(walk.tickCurrentId, walk.tickSpacing)).toBe(
        walk.currentTickArrayIndex
      );
      const at = `spacing ${walk.tickSpacing}, tick ${walk.tickCurrentId}, arrays [${walk.arraysWithLiquidity}]`;
      expect(`${at}: ${list(swapTickArrayIndexes(pool, "buy"))}`).toBe(
        `${at}: ${walk.buy}`
      );
      expect(`${at}: ${list(swapTickArrayIndexes(pool, "sell"))}`).toBe(
        `${at}: ${walk.sell}`
      );
      expect(list(swapTickArrayIndexes(pool, "buy", 10))).toBe(walk.buyUpTo10);
      expect(list(swapTickArrayIndexes(pool, "sell", 10))).toBe(
        walk.sellUpTo10
      );
    }
    expect(VECTORS.bitmapWalks.length).toBeGreaterThan(100);
  });

  test("the vectors hold walks with and without a bitmap extension, which is empty and changes nothing", () => {
    const flags = VECTORS.bitmapWalks.map(
      (walk) => walk.bitmapExtensionInitialized
    );
    expect(flags).toContain(true);
    expect(flags).toContain(false);
    // The same pool with and without the flag walks the same.
    const walks = new Map<string, Set<string>>();
    for (const walk of VECTORS.bitmapWalks) {
      const id = `${walk.tickSpacing}/${walk.tickCurrentId}/${walk.arraysWithLiquidity}`;
      const seen = walks.get(id) ?? new Set();
      seen.add(`${walk.buy}|${walk.sell}`);
      walks.set(id, seen);
    }
    for (const seen of walks.values()) expect(seen.size).toBe(1);
  });

  test("in a Bench pool: a sale names the floor's array, a buy both until the price leaves the floor's", () => {
    // 100 SOL at tick spacing 32: the floor's array is -14, the top's 108.
    const pool = (tickCurrentId: number) => ({
      tickCurrentId,
      tickSpacing: 32,
      tickArrayBitmap: tickArrayBitmapOf([-14, 108]),
    });
    // On the floor, and after a sale that crossed it.
    for (const tick of [-53_472, -53_473]) {
      expect(swapTickArrayIndexes(pool(tick), "buy")).toEqual([-14, 108]);
      expect(swapTickArrayIndexes(pool(tick), "sell")).toEqual([-14]);
    }
    // The floor's array ends at tick -53,249.
    expect(swapTickArrayIndexes(pool(-53_249), "buy")).toEqual([-14, 108]);
    expect(swapTickArrayIndexes(pool(-53_248), "buy")).toEqual([108]);
    expect(swapTickArrayIndexes(pool(-53_248), "sell")).toEqual([-14]);
    expect(swapTickArrayIndexes(pool(0), "buy")).toEqual([108]);
    expect(swapTickArrayIndexes(pool(0), "sell")).toEqual([-14]);
    // In the top's own array a sale passes the top first.
    expect(swapTickArrayIndexes(pool(443_615), "sell")).toEqual([108, -14]);
    expect(swapTickArrayIndexes(pool(443_616), "buy")).toEqual([108]);
    // Below the floor's array there is nothing to sell into.
    expect(swapTickArrayIndexes(pool(-57_345), "sell")).toEqual([]);
    expect(swapTickArrayIndexes(pool(-57_345), "buy")).toEqual([-14, 108]);
  });

  test("a walk goes one way, starts no earlier than the price and names each array once", () => {
    fc.assert(
      fc.property(
        tickArb,
        fc.constantFrom(7, 32, 64, 256),
        fc.uniqueArray(
          fc.integer({ min: -BITMAP_SIZE, max: BITMAP_SIZE - 1 }),
          { maxLength: 8 }
        ),
        fc.constantFrom("buy" as const, "sell" as const),
        fc.integer({ min: 1, max: 12 }),
        (tick, spacing, arrays, side, most) => {
          const bitmap = tickArrayBitmapOf(arrays);
          const from = tickArrayIndexOf(tick, spacing);
          const named = swapTickArrayIndexes(
            {
              tickCurrentId: tick,
              tickSpacing: spacing,
              tickArrayBitmap: bitmap,
            },
            side,
            most
          );
          // Exactly the arrays ahead, nearest first, as many as asked for.
          const ahead = arrays
            .filter((index) => (side === "buy" ? index >= from : index <= from))
            .sort((a, b) => (side === "buy" ? a - b : b - a));
          expect(named).toEqual(ahead.slice(0, most));
        }
      ),
      propertyOptions()
    );
  });

  test("a swap names at least one array", () => {
    const pool = {
      tickCurrentId: 0,
      tickSpacing: 64,
      tickArrayBitmap: tickArrayBitmapOf([0]),
    };
    for (const most of [0, -1, 1.5])
      expect(() => swapTickArrayIndexes(pool, "buy", most)).toThrow(RangeError);
  });
});

describe("a pool's bitmap", () => {
  test("the arrays put in are the arrays read out", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.integer({ min: -BITMAP_SIZE, max: BITMAP_SIZE - 1 })),
        (arrays) => {
          expect(tickArraysInBitmap(tickArrayBitmapOf(arrays))).toEqual(
            [...arrays].sort((a, b) => a - b)
          );
        }
      ),
      propertyOptions()
    );
    expect(tickArraysInBitmap(0n)).toEqual([]);
    expect(tickArrayBitmapOf([-512])).toBe(1n);
    expect(tickArrayBitmapOf([511])).toBe(1n << 1023n);
  });

  test("no array outside it", () => {
    for (const index of [-513, 512, 0.5])
      expect(() => tickArrayBitmapOf([index])).toThrow(RangeError);
    expect(inPoolBitmap(-512)).toBe(true);
    expect(inPoolBitmap(511)).toBe(true);
    expect(inPoolBitmap(-513)).toBe(false);
    expect(inPoolBitmap(512)).toBe(false);
  });
});
