/**
 * The trusted sale's bottom-up fill (docs/creator-withdrawal-model.md,
 * Presale and launch): the same whole-number arithmetic as the program's
 * `fill_orders` (anchor/programs/bench/src/instructions/fill.rs), so a
 * sale's outcome can be worked out off the chain and checked against it.
 *
 * Each order is an amount and a trust level: the biggest the sale may grow
 * while its buyer still buys. At the close the sale fills from 0 upward,
 * every new lamport split equally between the orders still active. An
 * order stops when it is full or when the sale reaches its level; the rest
 * of it is refunded. All orders' tokens add up to one buy of the final
 * total, so the launch stays one buy; each order's share of those tokens is
 * its weight: the curve's tokens of every stretch it was active in, split
 * equally among the orders active there.
 *
 * Whole numbers only, rounded down where they must be:
 * - an order that fills up stops at exactly its amount;
 * - when the sale reaches a level, each active order's share is
 *   `floor((level - stopped total) / active orders)`, and every order with
 *   that level stops there together, so the sale never passes a stopped
 *   order's level (it can stay below it by less than one lamport per order);
 * - a stretch's tokens are `R(a) - R(b)`, with `R(x) = floor(SUPPLY * M' /
 *   (M' + x))` and `M'` the pool's floor market cap over `1 - 1.5%` (the
 *   presale buy pays the launch fee on all it spends), shared out scaled by
 *   2^32;
 * - an order's tokens are `floor(weight * bought / total weight)`.
 *
 * Pure arithmetic. No server-only code.
 */
import { FEE_CLIFF_NUMERATOR, TOTAL_SUPPLY } from "../launch-template";
import { marketCapLamports } from "../market/numbers";

/** The level of an order with no limit: the largest u64. */
export const NO_LIMIT = (1n << 64n) - 1n;

/** Weights are kept scaled by 2^WEIGHT_SCALE_BITS, so equal shares lose less. */
export const WEIGHT_SCALE_BITS = 32n;

const FEE_DENOMINATOR = 1_000_000_000n;

/** One order, in lamports. */
export type FillOrder = { amount: bigint; level: bigint };

/** A finished fill: one entry per order, in the order they were given. */
export type FillResult = {
  /** The curve's start on gross lamports, `M'`. */
  curveM: bigint;
  /** What the sale fills: the launch's buy. */
  total: bigint;
  /** The sum of the orders' weights. */
  totalWeight: bigint;
  /** Lamports each order buys with; the rest of it is refunded. */
  fills: bigint[];
  /** Each order's share of the tokens, scaled. */
  weights: bigint[];
};

/**
 * `M'`: the market cap at the pool's floor price, over `1 - 1.5%`. The curve
 * is a constant product with the floor's market cap as a virtual SOL
 * reserve; on the lamports buyers pay, before the launch fee comes off, its
 * virtual reserve is this.
 */
export function fillCurveM(floorSqrtPrice: bigint): bigint {
  const floorMarketCap = marketCapLamports(floorSqrtPrice, TOTAL_SUPPLY);
  return (
    (floorMarketCap * FEE_DENOMINATOR) / (FEE_DENOMINATOR - FEE_CLIFF_NUMERATOR)
  );
}

/** The curve's tokens left with `x` lamports in: `floor(SUPPLY * M' / (M' + x))`. */
function curveTokensLeft(curveM: bigint, x: bigint): bigint {
  return (TOTAL_SUPPLY * curveM) / (curveM + x);
}

/**
 * Fills `orders` (in the order they were revealed) from 0 upward, at a pool
 * whose floor price is `floorSqrtPrice`. An order with amount 0 or level 0
 * fills nothing.
 */
export function fillOrders(
  orders: readonly FillOrder[],
  floorSqrtPrice: bigint
): FillResult {
  for (const order of orders) {
    if (order.amount < 0n || order.level < 0n || order.level > NO_LIMIT)
      throw new Error("An order's amount and level are u64s");
  }
  const curveM = fillCurveM(floorSqrtPrice);
  const count = orders.length;
  const fills = orders.map(() => 0n);
  const weights = orders.map(() => 0n);
  // Stable sorts: equal values keep the reveal order, as the program's
  // inserts do. The result doesn't depend on it.
  const indices = orders.map((_, i) => i);
  const byAmount = [...indices].sort(
    (a, b) => compare(orders[a].amount, orders[b].amount) || a - b
  );
  const byLevel = [...indices].sort(
    (a, b) => compare(orders[a].level, orders[b].level) || a - b
  );
  const stopped = orders.map(() => false);

  let nextByAmount = 0;
  let nextByLevel = 0;
  let active = BigInt(count);
  let stoppedTotal = 0n;
  let level = 0n;
  let pool = 0n;
  let weightSum = 0n;
  let totalWeight = 0n;
  let groupLevel: bigint | null = null;

  const stop = (index: number, fill: bigint) => {
    stopped[index] = true;
    fills[index] = fill;
    weights[index] = weightSum;
    stoppedTotal += fill;
    totalWeight += weightSum;
    active -= 1n;
  };
  const moveTo = (newPool: bigint, newLevel: bigint) => {
    const stretch =
      curveTokensLeft(curveM, pool) - curveTokensLeft(curveM, newPool);
    weightSum += (stretch << WEIGHT_SCALE_BITS) / active;
    pool = newPool;
    level = newLevel;
  };

  while (active > 0n) {
    if (groupLevel !== null) {
      while (nextByLevel < count && stopped[byLevel[nextByLevel]])
        nextByLevel += 1;
      const index = byLevel[nextByLevel];
      if (nextByLevel < count && orders[index].level === groupLevel) {
        stop(index, level);
        nextByLevel += 1;
      } else {
        groupLevel = null;
      }
      continue;
    }
    while (stopped[byAmount[nextByAmount]]) nextByAmount += 1;
    while (stopped[byLevel[nextByLevel]]) nextByLevel += 1;
    const smallest = orders[byAmount[nextByAmount]].amount;
    const lowest = orders[byLevel[nextByLevel]].level;
    if (stoppedTotal + active * smallest <= lowest) {
      // The smallest active order fills up before the sale reaches the
      // lowest active level.
      moveTo(stoppedTotal + active * smallest, smallest);
      stop(byAmount[nextByAmount], smallest);
      nextByAmount += 1;
    } else {
      // The sale reaches the lowest level first: every order with it stops
      // at the share it has then.
      const share = (lowest - stoppedTotal) / active;
      moveTo(stoppedTotal + active * share, share);
      groupLevel = lowest;
    }
  }
  return { curveM, total: stoppedTotal, totalWeight, fills, weights };
}

/** An order's tokens: `floor(weight * bought / totalWeight)`. */
export function tokensOf(
  weight: bigint,
  bought: bigint,
  totalWeight: bigint
): bigint {
  if (totalWeight === 0n) return 0n;
  return (weight * bought) / totalWeight;
}

/**
 * The tokens one buy of `lamports` gets on the ideal curve: what a test can
 * stand in for the launch's real buy, which DLMM Pro's grid makes a little
 * different.
 */
export function idealTokensBought(curveM: bigint, lamports: bigint): bigint {
  return curveTokensLeft(curveM, 0n) - curveTokensLeft(curveM, lamports);
}

function compare(a: bigint, b: bigint): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
