import { describe, expect, test } from "bun:test";
import { isqrt, solToLamports } from "./launch-template";

const SOL = 1_000_000_000n;

describe("the launch template", () => {
  test("isqrt is the floor of the square root", () => {
    for (const n of [0n, 1n, 2n, 3n, 4n, 15n, 16n, 17n, (1n << 128n) - 1n]) {
      const root = isqrt(n);
      expect(root * root <= n).toBe(true);
      expect((root + 1n) * (root + 1n) > n).toBe(true);
    }
    expect(() => isqrt(-1n)).toThrow();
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
