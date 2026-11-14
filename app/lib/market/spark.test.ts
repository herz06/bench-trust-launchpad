import { describe, expect, test } from "bun:test";
import { sparkShape } from "./spark";

describe("a token's 7-day line", () => {
  test("spreads the points over the width, the highest price at the top and the lowest at the bottom", () => {
    const shape = sparkShape([1, 3, 2], 100, 30);
    expect(shape?.line).toBe("M0.0 28.0L50.0 2.0L100.0 15.0");
    expect(shape?.area).toBe("M0.0 28.0L50.0 2.0L100.0 15.0L100 30L0 30Z");
    expect(shape?.end).toEqual([100, 15]);
  });

  test("rising where the newest price is at least the oldest", () => {
    expect(sparkShape([1, 0.5, 1], 90, 26)?.rising).toBe(true);
    expect(sparkShape([2, 3, 1.9], 90, 26)?.rising).toBe(false);
  });

  test("a flat line sits in the middle", () => {
    expect(sparkShape([5, 5, 5], 60, 20)?.line).toBe(
      "M0.0 10.0L30.0 10.0L60.0 10.0"
    );
  });

  test("no line from fewer than two usable points, or in no room", () => {
    expect(sparkShape(null, 90, 26)).toBeNull();
    expect(sparkShape(undefined, 90, 26)).toBeNull();
    expect(sparkShape([], 90, 26)).toBeNull();
    expect(sparkShape([1], 90, 26)).toBeNull();
    expect(
      sparkShape([1, Number.NaN, Number.POSITIVE_INFINITY], 90, 26)
    ).toBeNull();
    expect(sparkShape([1, 2], 0, 26)).toBeNull();
    expect(sparkShape([1, 2], 90, 4)).toBeNull();
  });

  test("points that aren't numbers are left out, not drawn as zero", () => {
    expect(sparkShape([1, Number.NaN, 3], 100, 30)?.line).toBe(
      "M0.0 28.0L100.0 2.0"
    );
  });
});
