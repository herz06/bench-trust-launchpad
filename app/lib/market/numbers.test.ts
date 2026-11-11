import { describe, expect, test } from "bun:test";
import { getBase64Encoder } from "@solana/kit";
import golden from "../../../anchor/programs/bench/tests/fixtures/quote.vectors.json";
import { decodeDammPool } from "../damm-pool";
import {
  DAMM_MAX_SQRT_PRICE,
  launchTemplate,
  openingSqrtPrice,
  presaleFee,
} from "../launch-template";
import {
  atMinimum,
  lamportsToSol,
  lamportsToUsd,
  nobodyCanSell,
  PRICE_DECIMALS,
  priceSol,
  priceUsd,
  tokenMarketCapLamports,
  trustedWithLamports,
  USD_SIGNIFICANT_DIGITS,
} from "./numbers";

const SOL = 1_000_000_000n;
/** The starting market cap every token launches with (docs/creator-withdrawal-model.md, Template). */
const M0 = 50n * SOL;
const template = launchTemplate(M0);

/** The program's position as a launch leaves it: the launch liquidity, its anchor slice locked for good. */
const launched = {
  unlockedLiquidity: template.launchLiquidity - template.anchorLiquidity,
  permanentLockedLiquidity: template.anchorLiquidity,
};
/** The position as a pull leaves it until its restart: the anchor slice alone. */
const anchorOnly = {
  unlockedLiquidity: 0n,
  permanentLockedLiquidity: template.anchorLiquidity,
};

/** A pool of the template at a price. */
const poolAt = (sqrtPrice: bigint) => ({
  sqrtPrice,
  sqrtMinPrice: template.sqrtMinPrice,
});
/**
 * The price with `s` lamports in the position. The spec's curve is
 * market cap = M0 * (1 + S / M0)^2, and the market cap goes with the square
 * of the sqrt price: sqrtPrice = sqrtMinPrice * (1 + S / M0).
 */
const sqrtPriceWith = (s: bigint) => (template.sqrtMinPrice * (M0 + s)) / M0;

describe("a token at its starting price", () => {
  const pool = poolAt(template.sqrtMinPrice);

  test("its market cap is the template's 50 SOL, to the lamport the square root rounds off", () => {
    const marketCap = tokenMarketCapLamports(pool.sqrtPrice);
    expect(marketCap).toBe(49_999_999_999n);
    expect(M0 - marketCap).toBe(1n);
  });

  test("nobody has trusted the owner with anything yet", () => {
    expect(trustedWithLamports(pool, launched)).toBe(0n);
    expect(trustedWithLamports(pool, anchorOnly)).toBe(0n);
  });

  test("the price is the pool's minimum: 50 SOL for 21,000,000 tokens", () => {
    expect(atMinimum(pool)).toBe(true);
    expect(priceSol(pool.sqrtPrice)).toBe("0.000002380952380");
  });
});

describe("with S SOL in the position", () => {
  test("'trusted with' is S, and the market cap is M0 * (1 + S / M0)^2", () => {
    for (const s of [1_000_000n, SOL, 10n * SOL, 50n * SOL]) {
      const pool = poolAt(sqrtPriceWith(s));
      expect(trustedWithLamports(pool, launched)).toBe(s);
      // The curve, to the lamport the rounding takes.
      const curve = ((M0 + s) * (M0 + s)) / M0;
      const marketCap = tokenMarketCapLamports(pool.sqrtPrice);
      expect(marketCap <= curve && curve - marketCap <= 1n).toBe(true);
      expect(atMinimum(pool)).toBe(false);
    }
    // 50 SOL in a token that started at 50 SOL: four times the market cap.
    expect(tokenMarketCapLamports(sqrtPriceWith(50n * SOL))).toBe(
      200n * SOL - 1n
    );
  });

  test("far up the curve it is S and the little the range's top adds: at most 1.2 parts in 10^11", () => {
    // The spec's curve is for a range without a top; the pool's ends at DAMM
    // v2's maximum price (docs/creator-withdrawal-model.md, Template).
    const top = (s: bigint) =>
      (s * template.sqrtMinPrice) /
      (DAMM_MAX_SQRT_PRICE - template.sqrtMinPrice);
    const over = (s: bigint) =>
      trustedWithLamports(poolAt(sqrtPriceWith(s)), launched) - s;
    expect(over(150n * SOL)).toBe(1n);
    expect(over(1_000n * SOL)).toBe(11n);
    expect(over(10_000n * SOL)).toBe(113n);
    for (const s of [150n * SOL, 1_000n * SOL, 10_000n * SOL, 98_000n * SOL]) {
      expect(over(s) >= 0n && over(s) <= top(s) + 1n).toBe(true);
      expect(top(s) * 1_000_000_000_000n <= s * 12n).toBe(true);
    }
  });

  test("after a launch it is the trusted sale's SOL less the pool's fee", () => {
    for (const presale of [1_000_000n, SOL, 2n * SOL, 10_000n * SOL]) {
      // The price the presale buy leaves, as the program's tests measured it.
      const pool = poolAt(openingSqrtPrice(template, presale));
      const reached = presale - presaleFee(presale);
      const trustedWith = trustedWithLamports(pool, launched);
      // Rounded down, as DAMM v2 would pay it out.
      expect(reached - trustedWith).toBe(1n);
    }
  });

  test("a position with only the permanently locked slice holds a ten-thousandth of it", () => {
    for (const s of [SOL, 10n * SOL, 50n * SOL]) {
      const pool = poolAt(sqrtPriceWith(s));
      expect(trustedWithLamports(pool, anchorOnly)).toBe(s / 10_000n);
      // What a pull takes out is the rest.
      expect(
        trustedWithLamports(pool, {
          unlockedLiquidity: launched.unlockedLiquidity,
          permanentLockedLiquidity: 0n,
        })
      ).toBe(s - s / 10_000n);
    }
  });

  test("the locked and the unlocked liquidity count alike", () => {
    const pool = poolAt(sqrtPriceWith(10n * SOL));
    expect(
      trustedWithLamports(pool, {
        unlockedLiquidity: 0n,
        permanentLockedLiquidity: template.launchLiquidity,
      })
    ).toBe(trustedWithLamports(pool, launched));
  });
});

describe("a price at the pool's minimum", () => {
  test("only the minimum itself: one step above it people can sell again", () => {
    expect(atMinimum(poolAt(template.sqrtMinPrice))).toBe(true);
    const above = poolAt(template.sqrtMinPrice + 1n);
    expect(atMinimum(above)).toBe(false);
    // Far less than a lamport's worth of price, though.
    expect(trustedWithLamports(above, launched)).toBe(0n);
  });

  test("it is the pool's own minimum that counts, whatever the template says now", () => {
    // A pool launched under a smaller template keeps its own range.
    const small = launchTemplate(SOL / 2n);
    expect(
      atMinimum({
        sqrtPrice: small.sqrtMinPrice,
        sqrtMinPrice: small.sqrtMinPrice,
      })
    ).toBe(true);
    expect(
      atMinimum({
        sqrtPrice: template.sqrtMinPrice,
        sqrtMinPrice: small.sqrtMinPrice,
      })
    ).toBe(false);
  });
});

describe("the price in SOL per whole token", () => {
  test("15 decimal places: ten significant digits at the starting price", () => {
    expect(PRICE_DECIMALS).toBe(15);
    const price = priceSol(template.sqrtMinPrice);
    expect(price).toBe("0.000002380952380");
    const significant = price.replace(".", "").replace(/^0+/, "");
    expect(significant).toBe("2380952380");
    expect(significant.length).toBeGreaterThanOrEqual(6);
  });

  test("a token is 10^6 base units and a SOL 10^9 lamports", () => {
    // A sqrt price of 1 (2^64 in Q64.64): one lamport per base unit.
    expect(priceSol(1n << 64n)).toBe("0.001000000000000");
    expect(priceSol(1_000n << 64n)).toBe("1000.000000000000000");
    // With 50 SOL in the position: four times the starting price.
    expect(priceSol(sqrtPriceWith(50n * SOL))).toBe("0.000009523809523");
  });

  test("rounded down, never up", () => {
    expect(priceSol((1n << 64n) - 1n)).toBe("0.000999999999999");
    expect(priceSol(0n)).toBe("0.000000000000000");
    expect(priceSol(1n)).toBe("0.000000000000000");
  });

  test("written out in full up to DAMM v2's maximum price", () => {
    expect(priceSol(DAMM_MAX_SQRT_PRICE)).toBe(
      "18446050713735950.759526560806235"
    );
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
    // 0.00000238095... SOL at 163.42 dollars a SOL.
    expect(priceUsd(template.sqrtMinPrice, 163.42)).toBe("0.000389095");
    expect(priceUsd(1n << 64n, 200)).toBe("0.200000");
    expect(priceUsd(0n, 163.42)).toBe("0.00000");
  });

  test("never an exponent, however small or large", () => {
    expect(lamportsToUsd(1n, 163.42)).toBe("0.000000163420");
    expect(lamportsToUsd(1n, 0.0001)).toBe("0.000000000000100000");
    expect(lamportsToUsd(10n ** 30n, 1e6)).toBe(`1${"0".repeat(27)}`);
    expect(priceUsd(DAMM_MAX_SQRT_PRICE, 163.42)).toBe("3014450000000000000");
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
      expect(() => priceUsd(template.sqrtMinPrice, usd)).toThrow(
        "Not a SOL/USD rate"
      );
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

describe("whether nobody can sell", () => {
  /**
   * A pool account as it stood just before a trade that the Rust test
   * anchor/programs/bench/tests/quote_vectors.rs made against the real DAMM
   * v2 program, by that trade's note.
   */
  const poolBefore = (note: string) => {
    const vector = golden.vectors.find((one) => one.note === note);
    if (!vector) throw new Error(`No recorded trade is noted "${note}"`);
    return {
      pool: decodeDammPool(
        new Uint8Array(getBase64Encoder().encode(vector.pool))
      ),
      filled: vector.filled,
      received: vector.received ?? null,
    };
  };

  test("at the pool's minimum, and in the band above it where no sale brings a lamport", () => {
    // At the minimum the program refuses every sale.
    const bottom = poolBefore("at the minimum: sell 1 base units");
    expect(bottom.filled).toBe(false);
    expect(atMinimum(bottom.pool)).toBe(true);
    expect(nobodyCanSell(bottom.pool)).toBe(true);

    // A holder sold as much as the pool could pay for: the price stopped a
    // hair above the minimum, and the program refuses every sale from there.
    // The price alone doesn't say so.
    const hair = poolBefore("a hair above the minimum: sell 1 base units");
    expect(hair.filled).toBe(false);
    expect(atMinimum(hair.pool)).toBe(false);
    expect(nobodyCanSell(hair.pool)).toBe(true);

    // One and two lamports of buying above the minimum: the most that can
    // be sold is filled, for nothing.
    for (const note of [
      "1 lamports above the minimum: the most that can be sold",
      "2 lamports above the minimum: the most that can be sold",
    ]) {
      const band = poolBefore(note);
      expect([note, band.filled, band.received]).toEqual([note, true, "0"]);
      expect(nobodyCanSell(band.pool)).toBe(true);
    }
  });

  test("not where a sale brings anything, however little", () => {
    // Three lamports of buying above the minimum: a sale brings one lamport.
    const three = poolBefore(
      "3 lamports above the minimum: the most that can be sold"
    );
    expect([three.filled, three.received]).toEqual([true, "1"]);
    expect(nobodyCanSell(three.pool)).toBe(false);
    // And at an ordinary price.
    const ordinary = poolBefore("3.25 SOL in: the most the pool can pay for");
    expect(ordinary.filled).toBe(true);
    expect(nobodyCanSell(ordinary.pool)).toBe(false);
  });

  test("a pool the quote doesn't know is judged by its price alone", () => {
    const { pool } = poolBefore("at the minimum: sell 1 base units");
    // Another fee mode than Bench's: the quote refuses such a pool.
    const other = { ...pool, fee: { ...pool.fee, baseFeeMode: 0 } };
    expect(nobodyCanSell(other)).toBe(true);
    expect(
      nobodyCanSell({ ...other, sqrtPrice: other.sqrtMinPrice + 1n })
    ).toBe(false);
  });
});
