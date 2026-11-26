import { describe, expect, test } from "bun:test";
import vectors from "../../../anchor/programs/bench/tests/fixtures/fill_vectors.json";
import {
  fillCurveM,
  fillOrders,
  idealTokensBought,
  NO_LIMIT,
  tokensOf,
} from "./fill";

const SOL = 1_000_000_000n;
const floor = BigInt(vectors.floorSqrtPrice);

describe("the bottom-up fill", () => {
  test("gives every vector exactly (the program's tests hold it to the same file)", () => {
    expect(vectors.cases.length).toBeGreaterThanOrEqual(70);
    for (const vector of vectors.cases) {
      const orders = vector.orders.map(([amount, level]) => ({
        amount: BigInt(amount),
        level: BigInt(level),
      }));
      const result = fillOrders(orders, floor);
      expect(result.curveM.toString()).toBe(vector.curveM);
      expect(result.total.toString()).toBe(vector.total);
      expect(result.totalWeight.toString()).toBe(vector.totalWeight);
      expect(result.fills.map(String)).toEqual(vector.fills);
      expect(result.weights.map(String)).toEqual(vector.weights);
      const bought = BigInt(vector.tokensBought);
      expect(idealTokensBought(result.curveM, result.total).toString()).toBe(
        vector.tokensBought
      );
      expect(
        result.weights.map((weight) =>
          tokensOf(weight, bought, result.totalWeight).toString()
        )
      ).toEqual(vector.tokens);
    }
  });

  test("example A: the four small orders get in before the big one", () => {
    const orders = [
      ...Array.from({ length: 4 }, () => ({
        amount: 10n * SOL,
        level: 40n * SOL,
      })),
      { amount: 60n * SOL, level: 200n * SOL },
    ];
    const result = fillOrders(orders, floor);
    expect(result.total).toBe(92n * SOL);
    expect(result.fills).toEqual([
      8n * SOL,
      8n * SOL,
      8n * SOL,
      8n * SOL,
      60n * SOL,
    ]);
  });

  test("example B: Ben 4, Ana 13 (7 back), Cleo 40", () => {
    const result = fillOrders(
      [
        { amount: 4n * SOL, level: 100n * SOL },
        { amount: 20n * SOL, level: 30n * SOL },
        { amount: 40n * SOL, level: 80n * SOL },
      ],
      floor
    );
    expect(result.total).toBe(57n * SOL);
    expect(result.fills).toEqual([4n * SOL, 13n * SOL, 40n * SOL]);
  });

  test("orders without a limit all fill, the smaller ones lower on the curve", () => {
    const result = fillOrders(
      [
        { amount: SOL, level: NO_LIMIT },
        { amount: 5n * SOL, level: NO_LIMIT },
      ],
      floor
    );
    expect(result.fills).toEqual([SOL, 5n * SOL]);
    const bought = idealTokensBought(result.curveM, result.total);
    const small = tokensOf(result.weights[0], bought, result.totalWeight);
    const big = tokensOf(result.weights[1], bought, result.totalWeight);
    // The small order paid less per token.
    expect(SOL * big).toBeLessThan(5n * SOL * small);
  });

  test("the curve starts at the floor's market cap over 1 - 1.5%", () => {
    expect(fillCurveM(floor)).toBe(BigInt(vectors.cases[0].curveM));
  });

  test("refuses amounts and levels that aren't u64s", () => {
    expect(() => fillOrders([{ amount: -1n, level: 1n }], floor)).toThrow();
    expect(() =>
      fillOrders([{ amount: 1n, level: NO_LIMIT + 1n }], floor)
    ).toThrow();
  });
});
