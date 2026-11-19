import { describe, expect, test } from "bun:test";
import {
  ANCHOR_DIVISOR,
  DAMM_MAX_SQRT_PRICE,
  FEE_FLOOR_MARKET_CAP,
  isqrt,
  launchTemplate,
  openingSqrtPrice,
  presaleFee,
  presaleTokens,
  solToLamports,
  TOTAL_SUPPLY,
} from "./launch-template";

const SOL = 1_000_000_000n;

describe("the launch template", () => {
  test("M0 = 100 SOL gives the docs' numbers", () => {
    const template = launchTemplate(100n * SOL);
    // docs/creator-withdrawal-model.md, Template.
    expect(template.sqrtMinPrice).toBe(1_272_946_276_726_963_957n);
    // docs/fee-schedule.md, Parameters.
    expect(template.feeSqrtPriceStepBps).toBe(15_970);
    // What the program stored for it on devnet (set_template, 2026-11-19).
    expect(template.launchLiquidity).toBe(
      26_731_871_811_695_747_898_606_900_914_454n
    );
    expect(template.anchorLiquidity).toBe(
      template.launchLiquidity / ANCHOR_DIVISOR
    );
  });

  test("M0 = 50 SOL, the template until 2026-11-19, gives its numbers", () => {
    const template = launchTemplate(50n * SOL);
    // The docs' numbers until 2026-11-19.
    expect(template.sqrtMinPrice).toBe(900_108_944_359_803_676n);
    expect(template.feeSqrtPriceStepBps).toBe(22_803);
    // The SDK's getLiquidityDeltaFromAmountA(supply, sqrtMin, sqrtMax) (cp-amm-sdk 1.5.1).
    expect(template.launchLiquidity).toBe(
      18_902_287_831_770_629_596_802_439_841_552n
    );
    expect(template.anchorLiquidity).toBe(
      template.launchLiquidity / ANCHOR_DIVISOR
    );
  });

  test("the derived numbers are the largest that satisfy their rules", () => {
    for (const m0 of [
      SOL,
      49_999_999_999n,
      50n * SOL,
      1_000n * SOL,
      12_345_678_901n,
    ]) {
      const { sqrtMinPrice, feeSqrtPriceStepBps, launchLiquidity } =
        launchTemplate(m0);
      // s^2 <= M0 * 2^128 / supply < (s + 1)^2
      const n = (m0 << 128n) / TOTAL_SUPPLY;
      expect(sqrtMinPrice * sqrtMinPrice <= n).toBe(true);
      expect((sqrtMinPrice + 1n) * (sqrtMinPrice + 1n) > n).toBe(true);
      // (10,000 + 19 * step)^2 * M0 <= 98,240 SOL * 10^8, and not for step + 1
      const limit = FEE_FLOOR_MARKET_CAP * 100_000_000n;
      const at = (step: bigint) => (10_000n + 19n * step) ** 2n * m0;
      const step = BigInt(feeSqrtPriceStepBps);
      expect(at(step) <= limit).toBe(true);
      expect(at(step + 1n) > limit).toBe(true);
      // liquidity = floor(supply * sMin * sMax / (sMax - sMin)): the largest
      // liquidity whose tokens (rounded up, as DAMM v2 takes them) fit the supply.
      const range = DAMM_MAX_SQRT_PRICE - sqrtMinPrice;
      const product = sqrtMinPrice * DAMM_MAX_SQRT_PRICE;
      expect(launchLiquidity * range <= TOTAL_SUPPLY * product).toBe(true);
      expect((launchLiquidity + 1n) * range > TOTAL_SUPPLY * product).toBe(
        true
      );
      const tokensTaken = (launchLiquidity * range + product - 1n) / product;
      expect(tokensTaken <= TOTAL_SUPPLY).toBe(true);
    }
  });

  test("refuses a starting market cap that can't be a template", () => {
    expect(() => launchTemplate(0n)).toThrow();
    expect(() => launchTemplate(-1n)).toThrow();
    expect(() => launchTemplate(1n << 64n)).toThrow();
    // At the fee's floor there's no room for 19 steps.
    expect(() => launchTemplate(FEE_FLOOR_MARKET_CAP)).toThrow();
  });

  test("isqrt is the floor of the square root", () => {
    for (const n of [0n, 1n, 2n, 3n, 4n, 15n, 16n, 17n, (1n << 128n) - 1n]) {
      const root = isqrt(n);
      expect(root * root <= n).toBe(true);
      expect((root + 1n) * (root + 1n) > n).toBe(true);
    }
    expect(() => isqrt(-1n)).toThrow();
  });

  test("the presale buys what DAMM v2 gave in the program's tests", () => {
    // Tokens the real DAMM v2 program handed out in the LiteSVM launches
    // (anchor/programs/bench/tests: launch.rs and close_sale.rs), per
    // starting market cap and presale.
    const bought: Array<[m0: bigint, presale: bigint, tokens: bigint]> = [
      [50n * SOL, 1_000_000n, 413_691_850n],
      [50n * SOL, 1_750_000_000n, 699_847_748_858n],
      [50n * SOL, 2n * SOL, 796_036_174_716n],
      [50n * SOL, 10_000n * SOL, 20_893_939_394_175n],
      [1_000_000n, 2n * SOL, 20_989_345_509_894n],
      [SOL, 2n * SOL, 13_929_292_929_307n],
      [1_000n * SOL, 2n * SOL, 41_288_661_337n],
      [97_000n * SOL, 2n * SOL, 426_486_183n],
    ];
    for (const [m0, presale, tokens] of bought)
      expect(presaleTokens(launchTemplate(m0), presale)).toBe(tokens);

    // The fee is 1.5% of the presale, rounded up.
    expect(presaleFee(SOL)).toBe(15_000_000n);
    expect(presaleFee(1_000_000n)).toBe(15_000n);
    expect(presaleFee(1n)).toBe(1n);
    expect(presaleFee(1_000_000_001n)).toBe(15_000_001n);

    // Without the range's top the curve gives a little less: 236 base units
    // on 10,000 SOL (docs/creator-withdrawal-model.md, Template).
    const net = 10_000n * SOL - presaleFee(10_000n * SOL);
    const withoutTop = (TOTAL_SUPPLY * net) / (50n * SOL + net);
    expect(20_893_939_394_175n - withoutTop).toBe(236n);
  });

  test("the opening price is the pool's after the presale", () => {
    // The pool's sqrt price after a 1 SOL presale in the program's tests.
    expect(openingSqrtPrice(launchTemplate(50n * SOL), SOL)).toBe(
      917_841_090_563_490_350n
    );
    // No presale, no move.
    const template = launchTemplate(50n * SOL);
    expect(openingSqrtPrice(template, 0n)).toBe(template.sqrtMinPrice);
  });

  test("SOL amounts convert exactly", () => {
    expect(solToLamports("50")).toBe(50n * SOL);
    expect(solToLamports("0.5")).toBe(SOL / 2n);
    expect(solToLamports("49.999999999")).toBe(49_999_999_999n);
    expect(solToLamports(" 1 ")).toBe(SOL);
    for (const bad of ["", "abc", "1.", ".5", "1.0000000001", "-1", "1e3"])
      expect(() => solToLamports(bad)).toThrow();
  });
});
