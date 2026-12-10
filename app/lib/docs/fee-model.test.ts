import { describe, expect, test } from "bun:test";
import {
  FEE_SPLIT,
  feeLabel,
  feeSteps,
  marketCapLabel,
  shareOfTradeLabel,
} from "./fee-model";

/** docs/fee-schedule.md, section 1: where each step starts, in SOL (M0 = 100 SOL). */
const DOC_TABLE = [
  100, 674, 1_759, 3_354, 5_458, 8_073, 11_198, 14_833, 18_978, 23_633, 28_798,
  34_473, 40_659, 47_354, 54_560, 62_275, 70_501, 79_237, 88_482, 98_238,
];

describe("the Docs page's fee model: DLMM Pro's schedule and split (fee-schedule.md, section 6)", () => {
  const steps = feeSteps();

  test("20 steps: 1.50% from the start, 0.06% less at each, 0.36% at the floor", () => {
    expect(steps).toHaveLength(20);
    expect(steps.map((step) => step.feeBps)).toEqual(
      Array.from({ length: 20 }, (_, k) => 150 - 6 * k)
    );
    expect(feeLabel(steps[0].feeBps)).toBe("1.50%");
    expect(feeLabel(steps[1].feeBps)).toBe("1.44%");
    expect(feeLabel(steps[19].feeBps)).toBe("0.36%");
  });

  test("each step starts where the doc says: the start at 100.017 SOL, the floor from 98,232 SOL, every edge the doc's table's to within 0.02% or a rounding", () => {
    expect(steps[0].fromMarketCapSol).toBeCloseTo(100.017, 6);
    expect(Math.round(steps[19].fromMarketCapSol)).toBe(98_231);
    expect(Math.ceil(steps[19].fromMarketCapSol)).toBe(98_232);
    steps.forEach((step, k) => {
      const table = DOC_TABLE[k];
      expect(
        Math.abs(step.fromMarketCapSol - table)
      ).toBeLessThanOrEqual(Math.max(1, table * 0.0002));
    });
    // Equal steps in the square root of the market cap.
    const roots = steps.map((step) => Math.sqrt(step.fromMarketCapSol));
    for (let k = 2; k < roots.length; k++)
      expect(roots[k] - roots[k - 1]).toBeCloseTo(roots[1] - roots[0], 9);
  });

  test("who gets what: Meteora 10% (a pool's cut through Bench's config), the owner and Bench 45% each, as shares of a trade at the start and at the floor", () => {
    expect(FEE_SPLIT.map((part) => [part.key, part.share])).toEqual([
      ["meteora", 0.1],
      ["owner", 0.45],
      ["bench", 0.45],
    ]);
    expect(FEE_SPLIT.reduce((sum, part) => sum + part.share, 0)).toBeCloseTo(
      1,
      12
    );
    const at = (bps: number) =>
      FEE_SPLIT.map((part) => shareOfTradeLabel(bps, part.share));
    // fee-schedule.md, sections 4 and 6: 0.15 / 0.675 / 0.675 at 1.50%, 0.036 / 0.162 / 0.162 at 0.36%.
    expect(at(150)).toEqual(["0.15%", "0.675%", "0.675%"]);
    expect(at(36)).toEqual(["0.036%", "0.162%", "0.162%"]);
  });

  test("market caps read short", () => {
    expect(steps.map((step) => marketCapLabel(step.fromMarketCapSol))).toEqual(
      [
        "100",
        "674",
        "1.8K",
        "3.4K",
        "5.5K",
        "8.1K",
        "11.2K",
        "14.8K",
        "19.0K",
        "23.6K",
        "28.8K",
        "34.5K",
        "40.7K",
        "47.4K",
        "54.6K",
        "62.3K",
        "70.5K",
        "79.2K",
        "88.5K",
        "98.2K",
      ]
    );
  });
});
