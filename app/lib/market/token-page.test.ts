import { describe, expect, test } from "bun:test";
import { supplyShareLabel } from "./token-page";

describe("the share of the supply an amount is", () => {
  test("in hundredths of a percent, rounded down", () => {
    // The whole supply is 21,000,000 tokens with 6 decimals.
    expect(supplyShareLabel("21000000000000")).toBe("100.00%");
    expect(supplyShareLabel("10500000000000")).toBe("50.00%");
    // 796,036.174716 tokens: 3.7906% of the supply.
    expect(supplyShareLabel("796036174716")).toBe("3.79%");
    // 0.0999...% is still 0.09%.
    expect(supplyShareLabel("20999999999")).toBe("0.09%");
    expect(supplyShareLabel("2100000000")).toBe("0.01%");
  });

  test("less than a hundredth of a percent says so, and nothing is nothing", () => {
    // 4,136.185171 tokens, what TT 11's trusted sale bought on devnet:
    // 0.0197% of the supply, rounded down.
    expect(supplyShareLabel("4136185171")).toBe("0.01%");
    expect(supplyShareLabel("2099999999")).toBe("<0.01%");
    expect(supplyShareLabel("1")).toBe("<0.01%");
    expect(supplyShareLabel("0")).toBe("0%");
  });

  test("what is no amount gets no figure", () => {
    for (const not of ["", "-1", "1.5", "1e9", "abc", " 1"])
      expect(supplyShareLabel(not)).toBe("—");
  });
});
