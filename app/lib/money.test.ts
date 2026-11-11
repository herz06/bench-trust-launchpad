import { describe, expect, test } from "bun:test";
import {
  ago,
  formatSol,
  formatSolPrice,
  formatUsd,
  formatUsdPrice,
  money,
  priceLabel,
} from "./money";

describe("how the pages write money", () => {
  test("dollars: cents below 100, whole dollars to 10,000, then K and M", () => {
    expect(formatUsd(0)).toBe("$0");
    expect(formatUsd(0.827305)).toBe("$0.83");
    expect(formatUsd(99.994)).toBe("$99.99");
    expect(formatUsd(4201.17)).toBe("$4,201");
    expect(formatUsd(12_345)).toBe("$12.3K");
    expect(formatUsd(2_500_000)).toBe("$2.50M");
    expect(formatUsd(-12.5)).toBe("-$12.50");
  });

  test("a price in dollars keeps three significant digits where it is tiny", () => {
    expect(formatUsdPrice(0)).toBe("$0");
    expect(formatUsdPrice(0.000200056)).toBe("$0.000200");
    expect(formatUsdPrice(0.0123)).toBe("$0.0123");
    expect(formatUsdPrice(1.5)).toBe("$1.5000");
  });

  test("SOL: up to three decimal places, and never a zero for something", () => {
    expect(formatSol(0n)).toBe("0 SOL");
    expect(formatSol(9_849_999n)).toBe("0.009 SOL");
    expect(formatSol(999_999n)).toBe("<0.001 SOL");
    expect(formatSol(50_019_709_703n)).toBe("50.019 SOL");
    expect(formatSol(2_000_000_000n)).toBe("2 SOL");
  });

  test("a price in SOL keeps three significant digits where it is tiny", () => {
    expect(formatSolPrice("0.000002381890938")).toBe("0.00000238 SOL");
    expect(formatSolPrice("0.012300000000000")).toBe("0.0123 SOL");
    expect(formatSolPrice("0.000000000000000")).toBe("0 SOL");
  });

  test("an amount is shown in dollars where the answer has a rate, in SOL otherwise", () => {
    const amount = { sol: "50.019709703", lamports: "50019709703" };
    expect(money({ ...amount, usd: "4201.17" })).toBe("$4,201");
    expect(money({ ...amount, usd: null })).toBe("50.019 SOL");
  });

  test("a price is shown in dollars where the answer has a rate, in SOL otherwise", () => {
    const price = { sol: "0.000002381890938" };
    expect(priceLabel({ ...price, usd: "0.000200056" })).toBe("$0.000200");
    expect(priceLabel({ ...price, usd: null })).toBe("0.00000238 SOL");
  });

  test("how long ago, in the largest unit that fits", () => {
    const now = 1_794_408_770;
    expect(ago(now - 30, now)).toBe("now");
    expect(ago(now - 90, now)).toBe("1m");
    expect(ago(now - 7_200, now)).toBe("2h");
    expect(ago(now - 3 * 86_400 - 5, now)).toBe("3d");
    // A moment a clock put slightly ahead is "now", not a negative time.
    expect(ago(now + 2, now)).toBe("now");
  });
});
