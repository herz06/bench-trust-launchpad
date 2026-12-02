import { describe, expect, test } from "bun:test";
import { maxSellTokens, quoteSell } from "../dlmm/quote";
import { poolNamed } from "../dlmm/test-pools";
import {
  formatFee,
  formatTokens,
  lamportsAsTyped,
  tokensAsTyped,
  tokensForProceeds,
  tokensToOneDecimal,
  typedLamports,
  typedTokens,
  formatTokensFine,
} from "./amounts";

const SOL = 1_000_000_000n;

describe("a typed amount, in lamports", () => {
  test("in SOL: to the lamport, rounded down", () => {
    expect(typedLamports("1", "sol", null)).toBe(SOL);
    expect(typedLamports("0.5", "sol", null)).toBe(SOL / 2n);
    expect(typedLamports(".25", "sol", null)).toBe(SOL / 4n);
    expect(typedLamports("2.", "sol", null)).toBe(2n * SOL);
    expect(typedLamports(" 0.001 ", "sol", null)).toBe(1_000_000n);
    expect(typedLamports("0.000000001", "sol", null)).toBe(1n);
    // More digits than a lamport has are cut off, not rounded up.
    expect(typedLamports("0.0000000019", "sol", null)).toBe(1n);
    expect(typedLamports("0", "sol", null)).toBe(0n);
    // A rate doesn't matter to an amount in SOL.
    expect(typedLamports("1", "sol", 163.42)).toBe(SOL);
  });

  test("in dollars: divided by the rate, rounded down", () => {
    // 100 dollars at 200 dollars a SOL is half a SOL.
    expect(typedLamports("100", "usd", 200)).toBe(SOL / 2n);
    expect(typedLamports("163.42", "usd", 163.42)).toBe(SOL);
    expect(typedLamports("0.01", "usd", 100)).toBe(100_000n);
    // 1 dollar at 3 dollars a SOL: a third, cut off.
    expect(typedLamports("1", "usd", 3)).toBe(333_333_333n);
    // Dollars have six decimals here; more are cut off.
    expect(typedLamports("0.0000019", "usd", 1)).toBe(1_000n);
  });

  test("what isn't an amount is none", () => {
    for (const not of [
      "",
      " ",
      "abc",
      "1,5",
      "1.2.3",
      "-1",
      "+1",
      "1e3",
      "$5",
      ".",
    ])
      for (const unit of ["usd", "sol"] as const)
        expect(typedLamports(not, unit, 100)).toBeNull();
  });

  test("dollars without a rate are no amount: nothing is guessed", () => {
    for (const rate of [null, 0, -5, NaN, Infinity])
      expect(typedLamports("100", "usd", rate)).toBeNull();
  });
});

describe("a sale's field: tokens, typed and written (decided 2026-12-02)", () => {
  test("typed tokens in base units: to the sixth decimal, cut off", () => {
    expect(typedTokens("1")).toBe(1_000_000n);
    expect(typedTokens("2859.352587")).toBe(2_859_352_587n);
    expect(typedTokens(".5")).toBe(500_000n);
    expect(typedTokens("20.")).toBe(20_000_000n);
    expect(typedTokens(" 0.000001 ")).toBe(1n);
    // More digits than a token has are cut off, not rounded up.
    expect(typedTokens("0.0000019")).toBe(1n);
    expect(typedTokens("0.0000009")).toBe(0n);
    expect(typedTokens("0")).toBe(0n);
    // More tokens than there are of any Bench token: still a number.
    expect(typedTokens("99999999999999999999")).toBe(10n ** 26n - 1_000_000n);
  });

  test("what isn't an amount is no number of tokens", () => {
    for (const not of ["", " ", "abc", "1,5", "1.2.3", "-1", "1e3", "$5", "."])
      expect(typedTokens(not)).toBeNull();
  });

  test("base units as a member would type them: every decimal that counts, no separators", () => {
    expect(tokensAsTyped(2_859_352_587n)).toBe("2859.352587");
    expect(tokensAsTyped(1_000_000n)).toBe("1");
    expect(tokensAsTyped(1_500_000n)).toBe("1.5");
    expect(tokensAsTyped(20_533_601_114n)).toBe("20533.601114");
    expect(tokensAsTyped(1n)).toBe("0.000001");
    expect(tokensAsTyped(0n)).toBe("0");
    // 21,000,000 tokens: no thousands separators, which the field refuses.
    expect(tokensAsTyped(21_000_000_000_000n)).toBe("21000000");
    // A quarter of a holding, as the 25% button fills it in.
    const holding = 2_859_352_587n;
    expect(tokensAsTyped((holding * 25n) / 100n)).toBe("714.838146");
    expect(typedTokens(tokensAsTyped((holding * 25n) / 100n))).toBe(
      (holding * 25n) / 100n
    );
  });

  test('a share and Max show one decimal, rounded down (the user, 2026-12-02: "just show one number behind the .")', () => {
    const holding = 2_859_352_587n;
    // 25% of 2,859.352587 tokens: the field shows 714.8, and that is what the share sells.
    const quarter = tokensToOneDecimal((holding * 25n) / 100n);
    expect(quarter).toBe(714_800_000n);
    expect(tokensAsTyped(quarter)).toBe("714.8");
    expect(typedTokens(tokensAsTyped(quarter))).toBe(quarter);
    // Max shows all of them to one decimal; the sale itself takes every one (plan.test.ts).
    expect(tokensAsTyped(tokensToOneDecimal(holding))).toBe("2859.3");
    // Rounded down, never up: 0.99 is 0.9, and 1.96 is 1.9.
    expect(tokensToOneDecimal(990_000n)).toBe(900_000n);
    expect(tokensToOneDecimal(1_960_000n)).toBe(1_900_000n);
    // Whole tokens and tenths stand as they are; "2.0" is written "2".
    expect(tokensToOneDecimal(2_000_000n)).toBe(2_000_000n);
    expect(tokensAsTyped(tokensToOneDecimal(2_040_000n))).toBe("2");
    expect(tokensToOneDecimal(100_000n)).toBe(100_000n);
    // Under a tenth an amount keeps its own digits: the field never shows 0 for tokens there are.
    expect(tokensToOneDecimal(99_999n)).toBe(99_999n);
    expect(tokensAsTyped(tokensToOneDecimal(50_000n))).toBe("0.05");
    expect(tokensToOneDecimal(1n)).toBe(1n);
    expect(tokensToOneDecimal(0n)).toBe(0n);
    // Never more than the amount: a share sells no token the member doesn't have.
    for (const amount of [1n, 99_999n, 100_001n, 714_838_146n, holding])
      expect(tokensToOneDecimal(amount) <= amount).toBe(true);
  });
});

describe("lamports as a member would type them", () => {
  test("in SOL, with up to four decimals, cut off", () => {
    expect(lamportsAsTyped(SOL, "sol", null)).toBe("1");
    expect(lamportsAsTyped(1_500_000_000n, "sol", null)).toBe("1.5");
    expect(lamportsAsTyped(123_456_789n, "sol", null)).toBe("0.1234");
    expect(lamportsAsTyped(99_999n, "sol", null)).toBe("0");
    expect(lamportsAsTyped(0n, "sol", null)).toBe("0");
  });

  test("in dollars, with two decimals, cut off; nothing without a rate", () => {
    expect(lamportsAsTyped(SOL, "usd", 163.42)).toBe("163.42");
    expect(lamportsAsTyped(SOL / 2n, "usd", 200)).toBe("100.00");
    expect(lamportsAsTyped(333_333_333n, "usd", 3)).toBe("0.99");
    expect(lamportsAsTyped(SOL, "usd", null)).toBe("");
    expect(lamportsAsTyped(SOL, "usd", 0)).toBe("");
  });

  test("what was typed for an amount never comes to more than the amount", () => {
    for (const lamports of [1n, 999n, 123_456_789n, 3n * SOL + 7n]) {
      const sol = typedLamports(
        lamportsAsTyped(lamports, "sol", null),
        "sol",
        null
      );
      expect(sol !== null && sol <= lamports).toBe(true);
      const usd = typedLamports(
        lamportsAsTyped(lamports, "usd", 163.42),
        "usd",
        163.42
      );
      expect(usd !== null && usd <= lamports).toBe(true);
    }
  });
});

describe("the tokens to sell for what a member wants to receive", () => {
  /**
   * A launch's pool on DLMM Pro after a buy for 10 SOL, an ordinary price
   * (app/lib/dlmm/test-pools.ts: the SDK's vectors). DLMM Pro's own quote
   * is the oracle: tokensForProceeds asks it through app/lib/amm/trade.ts.
   */
  const pool = poolNamed("after-10-sol");
  const most = maxSellTokens(pool);

  test("the fewest that bring at least that much", () => {
    for (const wanted of [1n, 1_000n, 1_000_000n, SOL / 10n, SOL, 3n * SOL]) {
      const tokens = tokensForProceeds(pool, wanted, most)!;
      expect(tokens > 0n).toBe(true);
      expect(quoteSell(pool, tokens)!.amountOut >= wanted).toBe(true);
      // One base unit fewer brings less than was wanted, or nothing.
      const fewer = tokens > 1n ? quoteSell(pool, tokens - 1n) : null;
      expect((fewer?.amountOut ?? 0n) < wanted).toBe(true);
    }
  });

  test("never more than the member holds or the pool can pay for", () => {
    const all = quoteSell(pool, most)!.amountOut;
    // Exactly what the largest sale brings: that sale.
    expect(tokensForProceeds(pool, all, most)).toBe(
      tokensForProceeds(pool, all, most * 2n)
    );
    // More than the pool can pay: no sale.
    expect(tokensForProceeds(pool, all + 1n, most * 2n)).toBeNull();
    // A member who holds a thousand tokens can't get a SOL out of them here.
    const holding = 1_000n * 1_000_000n;
    const theirs = quoteSell(pool, holding)!.amountOut;
    expect(tokensForProceeds(pool, theirs, holding)! <= holding).toBe(true);
    expect(tokensForProceeds(pool, theirs + 1n, holding)).toBeNull();
    // Nothing held, nothing wanted.
    expect(tokensForProceeds(pool, 1n, 0n)).toBeNull();
    expect(tokensForProceeds(pool, 0n, most)).toBeNull();
  });

  test("where nobody can sell, there is no sale", () => {
    // As launched, before the trusted sale's buy: the price on the floor,
    // and no SOL in the pool to pay a sale with.
    const empty = poolNamed("fresh");
    expect(maxSellTokens(empty)).toBe(0n);
    expect(tokensForProceeds(empty, 1n, 10n ** 12n)).toBeNull();
  });
});

describe("how the box writes tokens and fees", () => {
  test("tokens: whole above a thousand, two decimals below", () => {
    expect(formatTokens(1_234_567_890_123n)).toBe("1,234,567");
    expect(formatTokens(1_000_000_000n)).toBe("1,000");
    expect(formatTokens(999_990_000n)).toBe("999.99");
    expect(formatTokens(1_500_000n)).toBe("1.5");
    expect(formatTokens(1_000_000n)).toBe("1");
    expect(formatTokens(10_000n)).toBe("0.01");
    expect(formatTokens(9_999n)).toBe("<0.01");
    expect(formatTokens(0n)).toBe("0");
  });

  test("a fee as a percentage, as the pool charges it", () => {
    expect(formatFee(15_000_000n)).toBe("1.5%");
    expect(formatFee(14_400_000n)).toBe("1.44%");
    expect(formatFee(3_600_000n)).toBe("0.36%");
    expect(formatFee(10_000_000n)).toBe("1%");
    expect(formatFee(0n)).toBe("0%");
  });
});

describe("tokens to the hundredth, for the trade box's estimate", () => {
  test("cut to the hundredth, with thousands separators", () => {
    expect(formatTokensFine(350_278_319_999n)).toBe("350,278.31");
    expect(formatTokensFine(265_057_000_000n)).toBe("265,057");
    expect(formatTokensFine(1_500_000n)).toBe("1.5");
    expect(formatTokensFine(21_000_000_000_000n)).toBe("21,000,000");
  });

  test("less than a hundredth says so, and none is none", () => {
    expect(formatTokensFine(9_999n)).toBe("<0.01");
    expect(formatTokensFine(10_000n)).toBe("0.01");
    expect(formatTokensFine(0n)).toBe("0");
  });
});
