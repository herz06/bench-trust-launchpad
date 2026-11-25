import { describe, expect, test } from "bun:test";
import { getBase64Encoder } from "@solana/kit";
import golden from "../../../anchor/programs/bench/tests/fixtures/quote.vectors.json";
import { decodeDammPool, type DammPool } from "../damm-pool";
import { MAX_SQRT_PRICE } from "../dlmm/program";
import { poolNamed } from "../dlmm/test-pools";
import {
  DAMM_MAX_SQRT_PRICE,
  launchTemplate,
  openingSqrtPrice,
  presaleFee,
} from "../launch-template";
import { addressOf, marketPoolData } from "../server/test-market";
import {
  FEE_DENOMINATOR,
  feeNumerator,
  liquidityAmounts,
  quoteSellDown,
} from "../trade/quote";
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
/** What a pull takes out of the program's position: all but the anchor slice. */
const unlocked = template.launchLiquidity - template.anchorLiquidity;

/**
 * A Bench pool of the template at a price (Bench's fee schedule, fees in
 * SOL), holding the program's launch liquidity and `outside` liquidity of
 * other people's positions.
 */
const poolAt = (sqrtPrice: bigint, outside = 0n): DammPool =>
  decodeDammPool(
    marketPoolData({
      mint: addressOf(1, 1),
      sqrtPrice,
      liquidity: template.launchLiquidity + outside,
    })
  );
/**
 * The price with `s` lamports in the position. The spec's curve is
 * market cap = M0 * (1 + S / M0)^2, and the market cap goes with the square
 * of the sqrt price: sqrtPrice = sqrtMinPrice * (1 + S / M0).
 */
const sqrtPriceWith = (s: bigint) => (template.sqrtMinPrice * (M0 + s)) / M0;

/**
 * Prices of DLMM Pro pools, for the functions that take any pool's price:
 * a token's starting price, the floor DLMM Pro's grid puts nearest the
 * template's 100 SOL (the made-up pool "fresh" of Meteora's SDK,
 * app/lib/dlmm/test-pools.ts), and the price after a buy of 100 SOL from
 * there (made up as "after-100-sol").
 */
const FLOOR_PRICE = poolNamed("fresh").sqrtPrice;
const PRICE_AFTER_100_SOL = poolNamed("after-100-sol").sqrtPrice;

/** "Trusted with" for the program's launch position in `pool`: no restart owed and an empty vault, unless said otherwise. */
const trusted = (
  pool: DammPool,
  fields: {
    unlocked?: bigint;
    vaultTokens?: bigint;
    restartPending?: boolean;
  } = {}
) =>
  trustedWithLamports({
    pool,
    position: { unlockedLiquidity: fields.unlocked ?? unlocked },
    vaultTokens: fields.vaultTokens ?? 0n,
    restartPending: fields.restartPending ?? false,
  });
/** The SOL `liquidity` holds at the pool's price, rounded down, as DAMM v2 pays it out. */
const solOf = (pool: DammPool, liquidity: bigint) =>
  (liquidity * (pool.sqrtPrice - pool.sqrtMinPrice)) >> 128n;
/** The pool's fee on a sale that brings `lamports`, rounded up. */
const feeOn = (pool: DammPool, lamports: bigint) =>
  (lamports * feeNumerator(pool) + FEE_DENOMINATOR - 1n) / FEE_DENOMINATOR;

describe("a token at its starting price", () => {
  const pool = poolAt(template.sqrtMinPrice);

  test("its market cap is the template's 50 SOL, to the lamport the square root rounds off", () => {
    const marketCap = tokenMarketCapLamports(pool.sqrtPrice);
    expect(marketCap).toBe(49_999_999_999n);
    expect(M0 - marketCap).toBe(1n);
  });

  test("nobody has trusted the owner with anything yet", () => {
    expect(trusted(pool)).toBe(0n);
  });

  test("the price is the pool's minimum: 50 SOL for 21,000,000 tokens", () => {
    expect(atMinimum(pool)).toBe(true);
    expect(priceSol(pool.sqrtPrice)).toBe("0.000002380952380");
  });
});

describe("with S SOL in the position", () => {
  test("the market cap is M0 * (1 + S / M0)^2", () => {
    for (const s of [1_000_000n, SOL, 10n * SOL, 50n * SOL]) {
      const pool = poolAt(sqrtPriceWith(s));
      // The position holds S, to the lamport.
      expect(solOf(pool, template.launchLiquidity)).toBe(s);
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

  test("far up the curve the position holds S and the little the range's top adds: at most 1.2 parts in 10^11", () => {
    // The spec's curve is for a range without a top; the pool's ends at DAMM
    // v2's maximum price (docs/creator-withdrawal-model.md, Template).
    const top = (s: bigint) =>
      (s * template.sqrtMinPrice) /
      (DAMM_MAX_SQRT_PRICE - template.sqrtMinPrice);
    const over = (s: bigint) =>
      solOf(poolAt(sqrtPriceWith(s)), template.launchLiquidity) - s;
    expect(over(150n * SOL)).toBe(1n);
    expect(over(1_000n * SOL)).toBe(11n);
    expect(over(10_000n * SOL)).toBe(113n);
    for (const s of [150n * SOL, 1_000n * SOL, 10_000n * SOL, 98_000n * SOL]) {
      expect(over(s) >= 0n && over(s) <= top(s) + 1n).toBe(true);
      expect(top(s) * 1_000_000_000_000n <= s * 12n).toBe(true);
    }
  });
});

describe("'trusted with': what a pull would take out of the pool for the owner", () => {
  test("alone in its pool: the position's SOL, less the fee the price drop pays on the anchor's", () => {
    for (const s of [1_000_000n, SOL, 10n * SOL, 50n * SOL, 10_000n * SOL]) {
      const pool = poolAt(sqrtPriceWith(s));
      // The removal pays the unlocked part's SOL; the drop sells into the
      // anchor alone, takes its SOL all the way to the minimum, and pays the
      // pool's fee on it.
      const anchorSol = solOf(pool, template.anchorLiquidity);
      expect(trusted(pool)).toBe(
        solOf(pool, unlocked) + anchorSol - feeOn(pool, anchorSol)
      );
      // So it is the whole position's SOL, less that fee and at most a
      // lamport that the two roundings take apart.
      const whole = solOf(pool, template.launchLiquidity);
      const short = whole - trusted(pool) - feeOn(pool, anchorSol);
      expect(short >= 0n && short <= 1n).toBe(true);
    }
  });

  test("after a launch it is the trusted sale's SOL less the pool's fees", () => {
    for (const presale of [1_000_000n, SOL, 2n * SOL, 10_000n * SOL]) {
      // The price the presale buy leaves, as the program's tests measured it.
      const pool = poolAt(openingSqrtPrice(template, presale));
      const reached = presale - presaleFee(presale);
      const anchorSol = solOf(pool, template.anchorLiquidity);
      // Rounded down, as DAMM v2 would pay it out, and the drop's fee.
      const short = reached - trusted(pool) - feeOn(pool, anchorSol);
      expect(short >= 1n && short <= 2n).toBe(true);
    }
  });

  test("an outsider's SOL counts: where half the vault reaches the minimum, the drop takes all of it, less the fee", () => {
    const outside = template.launchLiquidity / 100n;
    const pool = poolAt(sqrtPriceWith(10n * SOL), outside);
    const rest = template.anchorLiquidity + outside;
    const restSol = solOf(pool, rest);
    expect(trusted(pool)).toBe(
      solOf(pool, unlocked) + restSol - feeOn(pool, restSol)
    );
    // About the outsider's 0.1 SOL more than alone, less 1.5%.
    const more = trusted(pool) - trusted(poolAt(sqrtPriceWith(10n * SOL)));
    const theirs = solOf(pool, outside);
    expect(theirs).toBe(SOL / 10n);
    expect(more <= theirs && more >= theirs - feeOn(pool, theirs) - 2n).toBe(
      true
    );
  });

  test("a big outsider: the drop stops where half the vault runs out, above the minimum", () => {
    const outside = 10n * template.launchLiquidity;
    const pool = poolAt(sqrtPriceWith(10n * SOL), outside);
    const left = { ...pool, liquidity: pool.liquidity - unlocked };
    const offered = liquidityAmounts(pool, unlocked).tokens / 2n;
    const drop = quoteSellDown(left, offered)!;
    expect(drop.reachesMinimum).toBe(false);
    expect(drop.tokensSold).toBe(offered);
    expect(trusted(pool)).toBe(solOf(pool, unlocked) + drop.amountOut);
    // More than alone, and less than all the SOL that is left in the pool.
    expect(trusted(pool) > trusted(poolAt(sqrtPriceWith(10n * SOL)))).toBe(
      true
    );
    expect(
      trusted(pool) < solOf(pool, unlocked) + solOf(pool, left.liquidity)
    ).toBe(true);
  });

  test("tokens already in the vault go into the drop too, half of them", () => {
    const big = poolAt(
      sqrtPriceWith(10n * SOL),
      10n * template.launchLiquidity
    );
    const extra = 1_000_000_000_000n;
    // Where half the vault falls short of the minimum, more tokens take more SOL.
    expect(trusted(big, { vaultTokens: extra }) > trusted(big)).toBe(true);
    // An odd one is the half the program rounds off.
    expect(trusted(big, { vaultTokens: 1n })).toBe(trusted(big));
    // Alone, the drop reaches the minimum anyway: nothing changes.
    const alone = poolAt(sqrtPriceWith(10n * SOL));
    expect(trusted(alone, { vaultTokens: extra })).toBe(trusted(alone));
  });

  test("nothing while a restart is owed, without unlocked liquidity, or in a pool Meteora has disabled", () => {
    const pool = poolAt(sqrtPriceWith(10n * SOL));
    expect(trusted(pool) > 0n).toBe(true);
    expect(trusted(pool, { restartPending: true })).toBe(0n);
    expect(trusted(pool, { unlocked: 0n })).toBe(0n);
    expect(trusted({ ...pool, poolStatus: 1 })).toBe(0n);
  });

  test("never more than all the SOL in the pool", () => {
    for (const s of [SOL, 10n * SOL, 1_000n * SOL])
      for (const outside of [
        0n,
        template.launchLiquidity / 1_000n,
        template.launchLiquidity,
        100n * template.launchLiquidity,
      ]) {
        const pool = poolAt(sqrtPriceWith(s), outside);
        expect(trusted(pool) <= solOf(pool, pool.liquidity)).toBe(true);
        expect(trusted(pool) >= solOf(pool, unlocked)).toBe(true);
      }
  });
});

describe("a price at the pool's minimum", () => {
  test("only the minimum itself: one step above it people can sell again", () => {
    expect(atMinimum(poolAt(template.sqrtMinPrice))).toBe(true);
    const above = poolAt(template.sqrtMinPrice + 1n);
    expect(atMinimum(above)).toBe(false);
    // Far less than a lamport's worth of price, though.
    expect(trusted(above)).toBe(0n);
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

  test("written out in full up to DAMM v2's maximum price", () => {
    expect(priceSol(DAMM_MAX_SQRT_PRICE)).toBe(
      "18446050713735950.759526560806235"
    );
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
