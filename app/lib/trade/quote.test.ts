/**
 * A trade's least acceptable fill (`minimumOut`) and the member's
 * slippage, worked out by hand. No network, no database:
 *   bun test app/lib/trade
 */
import { describe, expect, test } from "bun:test";
import {
  DEFAULT_SLIPPAGE_BPS,
  FEE_DENOMINATOR,
  MAX_SLIPPAGE_BPS,
  MIN_SLIPPAGE_BPS,
  SLIPPAGE_PRESETS_BPS,
  minimumOut,
} from "./quote";

const U64_MAX = (1n << 64n) - 1n;

describe("minimumOut", () => {
  test("by default 2.5% below the quote, rounded up: a fill more than 2.5% worse is refused, to the unit", () => {
    expect(DEFAULT_SLIPPAGE_BPS).toBe(250n);
    expect(minimumOut(1_000_000n)).toBe(975_000n);
    // 403,333,660.275 of 413,675,549.
    expect(minimumOut(413_675_549n)).toBe(403_333_661n);
    // 97.5 of 100 (97 would be 3% worse), 38.025 of 39, 39 of 40.
    expect(minimumOut(100n)).toBe(98n);
    expect(minimumOut(39n)).toBe(39n);
    expect(minimumOut(40n)).toBe(39n);
    // A trade quoted to bring something is never filled for nothing.
    expect(minimumOut(1n)).toBe(1n);
    expect(minimumOut(2n)).toBe(2n);
    expect(minimumOut(0n)).toBe(0n);
    expect(minimumOut(U64_MAX)).toBe((U64_MAX * 9_750n + 9_999n) / 10_000n);
    // Never more than the quote itself.
    for (const amount of [1n, 2n, 39n, 40n, 41n, 100n, 1_000_001n, U64_MAX])
      expect(minimumOut(amount) <= amount).toBe(true);
  });

  test("the member's own slippage: every preset, and anything from 0.1% to 25%", () => {
    expect([MIN_SLIPPAGE_BPS, MAX_SLIPPAGE_BPS]).toEqual([10n, 2_500n]);
    // 0.5%, 1%, 2.5%, 5% and 10%.
    expect(SLIPPAGE_PRESETS_BPS).toEqual([50n, 100n, 250n, 500n, 1_000n]);
    expect(
      SLIPPAGE_PRESETS_BPS.map((bps) => minimumOut(1_000_000n, bps))
    ).toEqual([995_000n, 990_000n, 975_000n, 950_000n, 900_000n]);
    // The bounds: 0.1% and 25%.
    expect(minimumOut(1_000_000n, 10n)).toBe(999_000n);
    expect(minimumOut(1_000_000n, 2_500n)).toBe(750_000n);
    // Rounded up at any slippage: 372,307,994.1 and 310,256,661.75 of
    // 413,675,549; 998.001 of 999; 2.25 of 3.
    expect(minimumOut(413_675_549n, 1_000n)).toBe(372_307_995n);
    expect(minimumOut(413_675_549n, 2_500n)).toBe(310_256_662n);
    expect(minimumOut(999n, 10n)).toBe(999n);
    expect(minimumOut(3n, 2_500n)).toBe(3n);
    // Never nothing for a quote of something, even at 25%.
    expect(minimumOut(1n, 2_500n)).toBe(1n);
  });

  test("no slippage outside 0.1% to 25%, and no negative amount", () => {
    for (const bps of [0n, 9n, 2_501n, 10_000n, -1n])
      expect(() => minimumOut(1_000_000n, bps)).toThrow(
        "The slippage is between 0.1% and 25%"
      );
    expect(() => minimumOut(-1n)).toThrow("can't be negative");
  });

  test("the fee's scale", () => {
    expect(FEE_DENOMINATOR).toBe(1_000_000_000n);
  });
});
