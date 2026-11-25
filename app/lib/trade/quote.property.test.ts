/**
 * Property tests of the least a trade may bring (quote.ts: minimumOut), for
 * any quote and any slippage a member may set:
 * - the minimum a trade is sent with is the least whole amount within the
 *   slippage, and never nothing for a quote of something;
 * - no slippage outside 0.1% to 25%, and no negative amount.
 * DLMM Pro's own quotes have theirs (app/lib/dlmm/quote.property.test.ts).
 * No network:
 *   bun test --conditions=react-server app/lib/trade/quote.property.test.ts
 */
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { propertyOptions } from "../property-testing";
import {
  DEFAULT_SLIPPAGE_BPS,
  MAX_SLIPPAGE_BPS,
  MIN_SLIPPAGE_BPS,
  SLIPPAGE_PRESETS_BPS,
  minimumOut,
} from "./quote";

const U64_MAX = (1n << 64n) - 1n;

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
