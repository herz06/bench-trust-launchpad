/**
 * Writes the bottom-up fill's test vectors
 * (anchor/programs/bench/tests/fixtures/fill_vectors.json), which the
 * program's tests and the app's tests both read: the program's `fill_orders`
 * and `payout` must give exactly what app/lib/trusted-sale/fill.ts gives.
 *
 *   bun scripts/fill-vectors.ts && npx prettier --write anchor/programs/bench/tests/fixtures/fill_vectors.json
 *
 * Deterministic: the random sales come from a fixed seed. The cases are the
 * docs' two examples (docs/creator-withdrawal-model.md, Presale and launch),
 * edge cases, and random sales with ties, orders without a limit and tiny
 * levels, all at the floor of today's template (100 SOL, tick spacing 32).
 */
import { writeFileSync } from "node:fs";
import { dlmmLaunchTemplate } from "../app/lib/dlmm/launch-template";
import {
  fillOrders,
  idealTokensBought,
  NO_LIMIT,
  tokensOf,
  type FillOrder,
} from "../app/lib/trusted-sale/fill";

const OUT = "anchor/programs/bench/tests/fixtures/fill_vectors.json";
const SOL = 1_000_000_000n;
const MIN_DEPOSIT = 1_000_000n;

const { floorSqrtPrice } = dlmmLaunchTemplate(100n * SOL, 32);

/** mulberry32: a small fixed-seed generator, so the file never changes by itself. */
function generator(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  /** A whole number from `low` to `high`, both included. */
  const between = (low: bigint, high: bigint) =>
    low +
    (BigInt(Math.floor(next() * 2 ** 32)) * (high - low + 1n)) / 2n ** 32n;
  return { next, between };
}

const of = (pairs: [bigint, bigint][]): FillOrder[] =>
  pairs.map(([amount, level]) => ({ amount, level }));

const cases: { name: string; orders: FillOrder[] }[] = [
  {
    name: "example A: four orders of 10 at 40 and one of 60 at 200",
    orders: of([
      [10n * SOL, 40n * SOL],
      [10n * SOL, 40n * SOL],
      [10n * SOL, 40n * SOL],
      [10n * SOL, 40n * SOL],
      [60n * SOL, 200n * SOL],
    ]),
  },
  {
    name: "example B: Ben 4 at 100, Ana 20 at 30, Cleo 40 at 80",
    orders: of([
      [4n * SOL, 100n * SOL],
      [20n * SOL, 30n * SOL],
      [40n * SOL, 80n * SOL],
    ]),
  },
  { name: "one order without a limit", orders: of([[10n * SOL, NO_LIMIT]]) },
  {
    name: "no limits: every order fills, the smaller ones lower down",
    orders: of([
      [1n * SOL, NO_LIMIT],
      [5n * SOL, NO_LIMIT],
      [20n * SOL, NO_LIMIT],
    ]),
  },
  {
    name: "equal levels stop together, with a remainder",
    orders: of([
      [10n * SOL, 10n * SOL + 2n],
      [10n * SOL, 10n * SOL + 2n],
      [10n * SOL, 10n * SOL + 2n],
      [10n * SOL, NO_LIMIT],
    ]),
  },
  {
    name: "a level below the first lamport's share fills nothing",
    orders: of([
      [1n * SOL, 3n],
      [1n * SOL, NO_LIMIT],
      [1n * SOL, NO_LIMIT],
      [1n * SOL, NO_LIMIT],
    ]),
  },
  {
    name: "a level below the order's own amount",
    orders: of([
      [50n * SOL, 6n * SOL],
      [2n * SOL, NO_LIMIT],
    ]),
  },
  {
    name: "a level exactly where a small order fills",
    orders: of([
      [2n * SOL, NO_LIMIT],
      [10n * SOL, 6n * SOL],
      [10n * SOL, NO_LIMIT],
    ]),
  },
  {
    name: "many equal amounts",
    orders: Array.from({ length: 12 }, () => ({
      amount: 3n * SOL,
      level: NO_LIMIT,
    })),
  },
  {
    name: "minimum deposits",
    orders: of([
      [MIN_DEPOSIT, MIN_DEPOSIT],
      [MIN_DEPOSIT, NO_LIMIT],
      [MIN_DEPOSIT, 2n * MIN_DEPOSIT],
    ]),
  },
  {
    name: "a large sale",
    orders: of([
      [4_000n * SOL, NO_LIMIT],
      [3_000n * SOL, 9_000n * SOL],
      [2_500n * SOL, 2_000n * SOL],
      [500n * SOL, NO_LIMIT],
    ]),
  },
];

const random = generator(20261126);
for (let c = 0; c < 60; c++) {
  const count = Number(random.between(1n, 40n));
  const orders: FillOrder[] = [];
  for (let i = 0; i < count; i++) {
    const pick = random.next();
    const amount =
      pick < 0.15
        ? MIN_DEPOSIT
        : pick < 0.6
          ? random.between(MIN_DEPOSIT, 2n * SOL)
          : random.between(MIN_DEPOSIT, 50n * SOL);
    const kind = random.next();
    const level =
      kind < 0.25
        ? NO_LIMIT
        : kind < 0.35 && orders.length > 0
          ? orders[orders.length - 1].level
          : kind < 0.55
            ? random.between(MIN_DEPOSIT, 20n * SOL)
            : random.between(MIN_DEPOSIT, 400n * SOL);
    orders.push({ amount, level });
  }
  cases.push({ name: `random ${c + 1}`, orders });
}

const text = (value: bigint) => value.toString();
const vectors = {
  about:
    "Written by scripts/fill-vectors.ts from app/lib/trusted-sale/fill.ts: the bottom-up fill of each case's orders (in reveal order) at the floor of today's template, and each order's tokens of the ideal curve's buy. Amounts and levels in lamports; weights scaled by 2^32.",
  floorSqrtPrice: text(floorSqrtPrice),
  cases: cases.map(({ name, orders }) => {
    const result = fillOrders(orders, floorSqrtPrice);
    const bought = idealTokensBought(result.curveM, result.total);
    return {
      name,
      orders: orders.map(({ amount, level }) => [text(amount), text(level)]),
      curveM: text(result.curveM),
      total: text(result.total),
      totalWeight: text(result.totalWeight),
      fills: result.fills.map(text),
      weights: result.weights.map(text),
      tokensBought: text(bought),
      tokens: result.weights.map((weight) =>
        text(tokensOf(weight, bought, result.totalWeight))
      ),
    };
  }),
};
writeFileSync(OUT, `${JSON.stringify(vectors, null, 2)}\n`);
console.log(`${vectors.cases.length} cases written to ${OUT}`);
