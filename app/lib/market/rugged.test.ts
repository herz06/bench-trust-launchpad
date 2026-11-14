import { describe, expect, test } from "bun:test";
import { ruggedLabel, ruggedRing } from "./rugged";

describe("what a token's image says about its owner's pulls", () => {
  test("in words, on hover", () => {
    expect(ruggedLabel(0)).toBe("Never rugged");
    expect(ruggedLabel(1)).toBe("Rugged once");
    expect(ruggedLabel(2)).toBe("Rugged twice");
    expect(ruggedLabel(3)).toBe("Rugged 3 times");
    expect(ruggedLabel(12)).toBe("Rugged 12 times");
  });

  test("the circle: none, red after one pull, darker red from the second", () => {
    expect(ruggedRing(0)).toBe("none");
    expect(ruggedRing(1)).toBe("once");
    expect(ruggedRing(2)).toBe("more");
    expect(ruggedRing(7)).toBe("more");
  });

  test("what isn't a count of pulls is no pull", () => {
    for (const odd of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(ruggedLabel(odd)).toBe("Never rugged");
      expect(ruggedRing(odd)).toBe("none");
    }
  });
});
