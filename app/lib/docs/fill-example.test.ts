import { describe, expect, test } from "bun:test";
import { dlmmLaunchTemplate, dlmmPresaleTokens } from "../dlmm/launch-template";
import { TOTAL_SUPPLY } from "../launch-template";
import { projectedOpening } from "../market/sale";
import { fillOrders, tokensOf } from "../trusted-sale/fill";
import {
  EXAMPLE_OPENING,
  EXAMPLE_ORDERS,
  EXAMPLE_START,
  EXAMPLE_STRETCHES,
  EXAMPLE_SUPPLY_PERCENT,
  EXAMPLE_TOKENS,
  EXAMPLE_TOTAL,
} from "./fill-example";

const LAMPORTS_PER_SOL = 1_000_000_000n;
/** A token's base units: six decimals. */
const BASE_UNITS = 1_000_000n;
/** The template Bench launches with: 100 SOL at a tick spacing of 32 (docs/dlmm-pro.md, section 2, item 1). */
const TICK_SPACING = 32;

const lamports = (sol: number) => BigInt(sol) * LAMPORTS_PER_SOL;
const template = dlmmLaunchTemplate(lamports(EXAMPLE_START), TICK_SPACING);
const fill = fillOrders(
  EXAMPLE_ORDERS.map((order) => ({
    amount: lamports(order.amount),
    level: lamports(order.level),
  })),
  template.floorSqrtPrice
);
const bought = dlmmPresaleTokens(template, fill.total);

describe("the Docs page's trusted sale example: example B as the app fills and launches it", () => {
  test("each order buys and gets back what the page says, and the launch buys with 57 SOL", () => {
    expect(fill.total).toBe(lamports(EXAMPLE_TOTAL));
    EXAMPLE_ORDERS.forEach((order, index) => {
      expect(fill.fills[index]).toBe(lamports(order.bought));
      expect(lamports(order.amount) - fill.fills[index]).toBe(
        lamports(order.back)
      );
    });
  });

  test("the three stretches add up: equal shares of each, from 0 to the total, to each order's buy", () => {
    let at = 0;
    for (const stretch of EXAMPLE_STRETCHES) {
      expect(stretch.from).toBe(at);
      expect(stretch.to - stretch.from).toBe(
        stretch.buyers.length * stretch.each
      );
      at = stretch.to;
    }
    expect(at).toBe(EXAMPLE_TOTAL);
    for (const order of EXAMPLE_ORDERS) {
      const inStretches = EXAMPLE_STRETCHES.filter((stretch) =>
        stretch.buyers.includes(order.name)
      ).reduce((sum, stretch) => sum + stretch.each, 0);
      expect(inStretches).toBe(order.bought);
    }
    // Ana's order stops where the sale reaches her level; Ben's and Cleo's
    // levels are never reached, so theirs stop full.
    expect(EXAMPLE_STRETCHES[1].to).toBe(EXAMPLE_ORDERS[1].level);
    expect(EXAMPLE_ORDERS[0].level).toBeGreaterThan(EXAMPLE_TOTAL);
    expect(EXAMPLE_ORDERS[2].level).toBeGreaterThan(EXAMPLE_TOTAL);
  });

  test("the tokens: the launch's buy, its share of the supply, each order's tokens and average price", () => {
    expect(bought / BASE_UNITS).toBe(BigInt(EXAMPLE_TOKENS));
    expect(Math.round((Number(bought) / Number(TOTAL_SUPPLY)) * 100)).toBe(
      EXAMPLE_SUPPLY_PERCENT
    );
    const startPrice =
      Number(template.snappedStartingMarketCap) / Number(TOTAL_SUPPLY);
    EXAMPLE_ORDERS.forEach((order, index) => {
      const tokens = tokensOf(fill.weights[index], bought, fill.totalWeight);
      expect(tokens / BASE_UNITS).toBe(BigInt(order.tokens));
      const average = Number(fill.fills[index]) / Number(tokens);
      expect(Math.round((average / startPrice) * 100) / 100).toBe(
        order.averagePrice
      );
    });
  });

  test("the token opens at about 244 SOL of market cap", () => {
    const opening = projectedOpening(
      lamports(EXAMPLE_START),
      fill.total,
      TICK_SPACING
    );
    expect(opening.tokens).toBe(bought);
    expect(Math.round(Number(opening.marketCapLamports) / 1e9)).toBe(
      EXAMPLE_OPENING
    );
  });
});
