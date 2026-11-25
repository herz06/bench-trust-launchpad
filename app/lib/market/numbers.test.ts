import { describe, expect, test } from "bun:test";
import { MAX_SQRT_PRICE } from "../dlmm/program";
import { poolNamed } from "../dlmm/test-pools";
import {
  lamportsToSol,
  lamportsToUsd,
  PRICE_DECIMALS,
  priceSol,
  priceUsd,
  USD_SIGNIFICANT_DIGITS,
} from "./numbers";

const SOL = 1_000_000_000n;

/**
 * Prices of DLMM Pro pools, for the functions that take any pool's price:
 * a token's starting price, the floor DLMM Pro's grid puts nearest the
 * template's 100 SOL (the made-up pool "fresh" of Meteora's SDK,
 * app/lib/dlmm/test-pools.ts), and the price after a buy of 100 SOL from
 * there (made up as "after-100-sol").
 */
const FLOOR_PRICE = poolNamed("fresh").sqrtPrice;
const PRICE_AFTER_100_SOL = poolNamed("after-100-sol").sqrtPrice;

describe("the price in SOL per whole token", () => {
  test("15 decimal places: ten significant digits at the starting price", () => {
    expect(PRICE_DECIMALS).toBe(15);
    // The floor's price, 1,273,057,583,493,198,633 in Q64.64, squared: 100
    // SOL and a little for 21,000,000 tokens.
    const price = priceSol(FLOOR_PRICE);
    expect(price).toBe("0.000004762737562");
    const significant = price.replace(".", "").replace(/^0+/, "");
    expect(significant).toBe("4762737562");
    expect(significant.length).toBeGreaterThanOrEqual(6);
  });

  test("a token is 10^6 base units and a SOL 10^9 lamports", () => {
    // A sqrt price of 1 (2^64 in Q64.64): one lamport per base unit.
    expect(priceSol(1n << 64n)).toBe("0.001000000000000");
    expect(priceSol(1_000n << 64n)).toBe("1000.000000000000000");
    // After a buy of 100 SOL from the floor, 2,526,800,038,471,000,654 in
    // Q64.64: about four times the starting price.
    expect(priceSol(PRICE_AFTER_100_SOL)).toBe("0.000018763001128");
  });

  test("rounded down, never up", () => {
    expect(priceSol((1n << 64n) - 1n)).toBe("0.000999999999999");
    expect(priceSol(0n)).toBe("0.000000000000000");
    expect(priceSol(1n)).toBe("0.000000000000000");
  });

  test("written out in full up to DLMM Pro's highest price", () => {
    // MAX_SQRT_PRICE of DLMM Pro's interface file, squared.
    expect(MAX_SQRT_PRICE).toBe(79_226_673_515_401_279_992_447_579_055n);
    expect(priceSol(MAX_SQRT_PRICE)).toBe("18446050711097703.529776342892403");
  });

  test("a negative price is refused", () => {
    expect(() => priceSol(-1n)).toThrow("can't be negative");
  });
});

describe("lamports in SOL", () => {
  test("all nine decimal places, exactly", () => {
    expect(lamportsToSol(50n * SOL)).toBe("50.000000000");
    expect(lamportsToSol(49_999_999_999n)).toBe("49.999999999");
    expect(lamportsToSol(1n)).toBe("0.000000001");
    expect(lamportsToSol(0n)).toBe("0.000000000");
    expect(lamportsToSol((1n << 64n) - 1n)).toBe("18446744073.709551615");
  });

  test("a negative amount is refused", () => {
    expect(() => lamportsToSol(-1n)).toThrow("can't be negative");
  });
});

describe("dollars", () => {
  test("six significant digits", () => {
    expect(USD_SIGNIFICANT_DIGITS).toBe(6);
    // The template's 50 SOL at 163.42 dollars a SOL.
    expect(lamportsToUsd(50n * SOL, 163.42)).toBe("8171.00");
    expect(lamportsToUsd(49_999_999_999n, 163.42)).toBe("8171.00");
    expect(lamportsToUsd(123_456_789n, 100)).toBe("12.3457");
    // The market cap where the fee reaches its floor: nothing after the sixth digit.
    expect(lamportsToUsd(98_240n * SOL, 163.42)).toBe("16054400");
    expect(lamportsToUsd(0n, 163.42)).toBe("0.00000");
  });

  test("rounded to the nearest, carrying into the next digit", () => {
    expect(lamportsToUsd(999_999_499_999n, 1)).toBe("999.999");
    expect(lamportsToUsd(999_999_500_000n, 1)).toBe("1000.00");
  });

  test("the price in dollars at the starting price", () => {
    // 0.00000476273... SOL at 163.42 dollars a SOL.
    expect(priceUsd(FLOOR_PRICE, 163.42)).toBe("0.000778327");
    expect(priceUsd(1n << 64n, 200)).toBe("0.200000");
    expect(priceUsd(0n, 163.42)).toBe("0.00000");
  });

  test("never an exponent, however small or large", () => {
    expect(lamportsToUsd(1n, 163.42)).toBe("0.000000163420");
    expect(lamportsToUsd(1n, 0.0001)).toBe("0.000000000000100000");
    expect(lamportsToUsd(10n ** 30n, 1e6)).toBe(`1${"0".repeat(27)}`);
    expect(priceUsd(MAX_SQRT_PRICE, 163.42)).toBe("3014450000000000000");
    // 163.42 / 2^128 / 10^3 is 4.80248 * 10^-40.
    expect(priceUsd(1n, 163.42)).toBe(`0.${"0".repeat(39)}480248`);

    // Every size in between: digits and at most one point, and the number
    // that six significant digits make of the value.
    for (let power = 0n; power <= 30n; power++) {
      for (const usd of [0.000731, 1, 163.42, 98_765.4321]) {
        const lamports = 7n * 10n ** power + 123n;
        const written = lamportsToUsd(lamports, usd);
        expect(written).toMatch(/^[0-9]+(\.[0-9]+)?$/);
        expect(Number(written)).toBe(
          Number(((Number(lamports) / 1e9) * usd).toPrecision(6))
        );
        // Six digits carry the value; whatever follows them only fills up
        // to the point.
        const digits = written.replace(".", "").replace(/^0+/, "");
        expect(digits.length).toBeGreaterThanOrEqual(6);
        expect(digits.slice(6)).toMatch(/^0*$/);
        if (written.includes(".")) expect(digits.length).toBe(6);
      }
    }
  });

  test("only a positive, finite rate is a rate", () => {
    for (const usd of [0, -1, NaN, Infinity, -Infinity]) {
      expect(() => lamportsToUsd(SOL, usd)).toThrow("Not a SOL/USD rate");
      expect(() => priceUsd(FLOOR_PRICE, usd)).toThrow("Not a SOL/USD rate");
    }
  });

  test("a negative amount, and one too large to be a number, are refused", () => {
    expect(() => lamportsToUsd(-1n, 163.42)).toThrow("can't be negative");
    expect(() => priceUsd(-1n, 163.42)).toThrow("can't be negative");
    expect(() => lamportsToUsd(10n ** 400n, 163.42)).toThrow(
      "Not an amount in dollars"
    );
  });
});
