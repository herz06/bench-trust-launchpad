import { describe, expect, test } from "bun:test";
import {
  ago,
  agoLabel,
  formatPct,
  formatSol,
  formatSolExact,
  formatSolPrecise,
  formatSolPrice,
  formatUsd,
  formatUsdPrice,
  lamportsLabel,
  lamportsMostTypeable,
  lamportsRounded,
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

describe("lamports a member's own browser worked out", () => {
  test("in dollars at the rate, always with their cents: never rounded to whole dollars", () => {
    expect(lamportsLabel(1_000_000_000n, 84.62)).toBe("$84.62");
    expect(lamportsLabel(5_909_950_366n, 84.62)).toBe("$500.10");
    // What a page would otherwise write as "$500" twice.
    expect(lamportsLabel(5_908_768_612n, 84.62)).toBe("$500.00");
    expect(lamportsLabel(5_911_723_000n, 84.62)).toBe("$500.25");
    expect(lamportsLabel(150_000_000_000n, 84.62)).toBe("$12,693.00");
    expect(lamportsLabel(0n, 84.62)).toBe("$0.00");
  });

  test("less than half a cent is something", () => {
    expect(lamportsLabel(5_000n, 84.62)).toBe("<$0.01");
    expect(lamportsLabel(59_087n, 84.62)).toBe("<$0.01");
    expect(lamportsLabel(59_089n, 84.62)).toBe("$0.01");
  });

  test("in SOL to the millionth where there is no rate", () => {
    for (const none of [null, 0, -3, Number.NaN, Number.POSITIVE_INFINITY])
      expect(lamportsLabel(11_817_359n, none)).toBe("0.011817 SOL");
  });
});

describe("SOL to the millionth", () => {
  test("cut off, without trailing zeros", () => {
    expect(formatSolPrecise(1_000_000_000n)).toBe("1 SOL");
    expect(formatSolPrecise(11_817_359n)).toBe("0.011817 SOL");
    expect(formatSolPrecise(1_500_000_000n)).toBe("1.5 SOL");
    expect(formatSolPrecise(999_999_999n)).toBe("0.999999 SOL");
    expect(formatSolPrecise(0n)).toBe("0 SOL");
    expect(formatSolPrecise(1_488_440n)).toBe("0.001488 SOL");
    expect(formatSolPrecise(-2_500_000n)).toBe("-0.0025 SOL");
  });

  test("less than a millionth is something", () => {
    expect(formatSolPrecise(999n)).toBe("<0.000001 SOL");
    expect(formatSolPrecise(1_000n)).toBe("0.000001 SOL");
  });
});

describe("SOL to the lamport", () => {
  test("all nine places where they are needed, none that are zero", () => {
    expect(formatSolExact(11_910_433n)).toBe("0.011910433 SOL");
    expect(formatSolExact(1_000_000n)).toBe("0.001 SOL");
    expect(formatSolExact(2_000_000_000n)).toBe("2 SOL");
    expect(formatSolExact(1n)).toBe("0.000000001 SOL");
    expect(formatSolExact(0n)).toBe("0 SOL");
    expect(formatSolExact(-1_500_000_000n)).toBe("-1.5 SOL");
  });
});

describe("a least or a most amount", () => {
  test("rounded to the cent upwards or downwards, so that typing it keeps the sentence true", () => {
    // 0.001 SOL at $83.96 is $0.08396.
    expect(lamportsRounded(1_000_000n, 83.96, "up")).toBe("$0.09");
    expect(lamportsRounded(1_000_000n, 83.96, "down")).toBe("$0.08");
    // Whole cents stay as they are either way: 1 SOL at $100.
    expect(lamportsRounded(1_000_000_000n, 100, "up")).toBe("$100.00");
    expect(lamportsRounded(1_000_000_000n, 100, "down")).toBe("$100.00");
    // Thousands are written with their separator.
    expect(lamportsRounded(20_000_000_000n, 83.96, "down")).toBe("$1,679.20");
  });

  test("exact to the cent however large: the cents are never written through a float", () => {
    // 886,628,965.568925955 SOL at $79,366.62 is $70,368,744,191,302.0399...
    // A float holds whole cents exactly only below about 35 trillion
    // dollars: written through one, "up" said .05 here.
    expect(lamportsRounded(886_628_965_568_925_955n, 79_366.62, "up")).toBe(
      "$70,368,744,191,302.04"
    );
    expect(lamportsRounded(886_628_965_568_925_955n, 79_366.62, "down")).toBe(
      "$70,368,744,191,302.03"
    );
    // The largest amount a wallet can hold, at a rate a cent can show.
    expect(lamportsRounded((1n << 64n) - 1n, 0.01, "down")).toBe(
      "$184,467,440.73"
    );
  });

  test("without a rate: SOL to the lamport", () => {
    expect(lamportsRounded(1_234_567n, null, "up")).toBe("0.001234567 SOL");
    expect(lamportsRounded(1_234_567n, 0, "down")).toBe("0.001234567 SOL");
  });
});

describe("the most a member can type (step 10)", () => {
  test("the cents rounded down, and what they stand for typed back", () => {
    // 1,050,000 lamports at $83.96 is $0.08816: $0.08, which types back as
    // 952,834 lamports; $0.09 would be 1,071,939, more than there is.
    expect(lamportsMostTypeable(1_050_000n, 83.96)).toEqual({
      text: "$0.08",
      lamports: 952_834n,
    });
  });

  test("or one cent more, where that still types back to no more", () => {
    // 1,071,939 lamports is $0.0899999 at the rate, rounded down $0.08. Typed
    // back, $0.09 is 1,071,939 lamports exactly: it fits.
    expect(lamportsRounded(1_071_939n, 83.96, "down")).toBe("$0.08");
    expect(lamportsMostTypeable(1_071_939n, 83.96)).toEqual({
      text: "$0.09",
      lamports: 1_071_939n,
    });
    expect(lamportsMostTypeable(1_071_938n, 83.96).text).toBe("$0.08");
  });

  test("written as a sentence writes it, and SOL to the lamport without a rate", () => {
    expect(lamportsMostTypeable(20_000_000_000n, 83.96)).toEqual({
      text: "$1,679.20",
      lamports: 20_000_000_000n,
    });
    expect(lamportsMostTypeable(1_234_567n, null)).toEqual({
      text: "0.001234567 SOL",
      lamports: 1_234_567n,
    });
  });
});

describe("how long ago, as a list says it", () => {
  test("just now within the minute, then the largest unit that fits", () => {
    expect(agoLabel(1_000, 1_000)).toBe("just now");
    expect(agoLabel(1_000, 1_059)).toBe("just now");
    expect(agoLabel(1_000, 1_060)).toBe("1m ago");
    expect(agoLabel(1_000, 1_000 + 3 * 3_600)).toBe("3h ago");
    expect(agoLabel(1_000, 1_000 + 2 * 86_400)).toBe("2d ago");
    // A clock that is a little behind the chain's.
    expect(agoLabel(1_000, 990)).toBe("just now");
  });
});

describe("a change in percent", () => {
  test("one decimal, a plus for a rise and a real minus for a fall", () => {
    expect(formatPct(1.234)).toBe("+1.2%");
    expect(formatPct(-1.068)).toBe("−1.1%");
    expect(formatPct(250)).toBe("+250.0%");
    expect(formatPct(-99.96)).toBe("−100.0%");
  });

  test("what rounds to nothing is 0.0%, without a sign", () => {
    expect(formatPct(0)).toBe("0.0%");
    expect(formatPct(0.04)).toBe("0.0%");
    expect(formatPct(-0.04)).toBe("0.0%");
  });
});
