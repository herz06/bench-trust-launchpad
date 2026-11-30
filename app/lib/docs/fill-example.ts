/**
 * The Docs page's worked example of a trusted sale (UI round 9, 2026-11-30;
 * the user: "add an example for the trusted sale distribution, with refunds
 * etc. just three participants with different trust levels"): example B of
 * docs/creator-withdrawal-model.md (Presale and launch), with what each order
 * gets as built. Ben orders 4 SOL at a trust level of 100 SOL, Ana 20 at 30,
 * Cleo 40 at 80, in a token that starts at 100 SOL.
 *
 * The numbers are written out, so the page carries no fill arithmetic;
 * fill-example.test.ts works every one of them out again with the app's own
 * fill (app/lib/trusted-sale/fill.ts) and launch (app/lib/dlmm/) on the
 * template of 100 SOL at a tick spacing of 32, and fails if one differs.
 */

/** One order and what it came to. Amounts in SOL. */
export type ExampleOrder = {
  name: string;
  /** The order: its amount, and its trust level, the most the sale may hold while it still buys. */
  amount: number;
  level: number;
  /** What it bought with at the launch, and what came back to its buyer after it. */
  bought: number;
  back: number;
  /** Its tokens, whole, as the app shows them. */
  tokens: number;
  /** What it paid a token on average, as a multiple of the starting price, to two decimals. */
  averagePrice: number;
};

/** One stretch of the fill: from where to where the sale grew, who bought in it, and how much each. */
export type ExampleStretch = {
  from: number;
  to: number;
  buyers: readonly string[];
  each: number;
};

/** The token's starting market cap, in SOL. */
export const EXAMPLE_START = 100;

export const EXAMPLE_ORDERS: readonly ExampleOrder[] = [
  {
    name: "Ben",
    amount: 4,
    level: 100,
    bought: 4,
    back: 0,
    tokens: 739_823,
    averagePrice: 1.14,
  },
  {
    name: "Ana",
    amount: 20,
    level: 30,
    bought: 13,
    back: 7,
    tokens: 2_024_786,
    averagePrice: 1.35,
  },
  {
    name: "Cleo",
    amount: 40,
    level: 80,
    bought: 40,
    back: 0,
    tokens: 4_785_506,
    averagePrice: 1.75,
  },
];

export const EXAMPLE_STRETCHES: readonly ExampleStretch[] = [
  { from: 0, to: 12, buyers: ["Ben", "Ana", "Cleo"], each: 4 },
  { from: 12, to: 30, buyers: ["Ana", "Cleo"], each: 9 },
  { from: 30, to: 57, buyers: ["Cleo"], each: 27 },
];

/** What the launch buys with, in SOL: the sum of what the orders bought. */
export const EXAMPLE_TOTAL = 57;

/** The tokens the launch's buy gets, whole, and their share of the supply in whole percent. */
export const EXAMPLE_TOKENS = 7_550_116;
export const EXAMPLE_SUPPLY_PERCENT = 36;

/** The market cap the token opens at, in SOL, rounded. */
export const EXAMPLE_OPENING = 244;
