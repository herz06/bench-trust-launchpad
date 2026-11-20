/**
 * The fee, the quotes and the depth of a pool, asked of its AMM (trade.ts).
 * Every pool is DAMM v2's, so on every pool account the program's own test
 * recorded (anchor/programs/bench/tests/fixtures/quote.vectors.json, through
 * app/lib/trade/test-pools.ts) each answer has to be DAMM v2's own
 * (app/lib/trade/quote.ts), which quote.test.ts holds against the program.
 * No network:
 *   bun test --conditions=react-server app/lib/amm/trade.test.ts
 */
import { describe, expect, test } from "bun:test";
import { getBase64Encoder } from "@solana/kit";
import golden from "../../../anchor/programs/bench/tests/fixtures/quote.vectors.json";
import { decodeDammPool } from "../damm-pool";
import { sandwichSize } from "../trade/protection";
import {
  FEE_DENOMINATOR,
  feeNumerator,
  maxSellTokens,
  quoteBuy,
  quoteSell,
} from "../trade/quote";
import { ENABLED_POOLS, RECORDED_POOLS } from "../trade/test-pools";
import {
  depthOn,
  feeNumeratorOn,
  maxSellTokensOn,
  quoteBuyOn,
  quoteSellOn,
  type TradePool,
} from "./trade";

const U64_MAX = (1n << 64n) - 1n;

/** Amounts from nothing to more than a token account holds. */
const AMOUNTS = [
  0n,
  1n,
  999n,
  1_000_000n,
  1_000_000_000n,
  50_000_000_000n,
  5_000_000_000_000n,
  U64_MAX,
  U64_MAX + 1n,
];

/** A pool whose fee Bench can't quote: one with DAMM v2's dynamic fee. */
const notBench = (pool: TradePool): TradePool => ({
  ...pool,
  dynamicFee: true,
});

/** A launch of the 50 SOL template at its opening price, as the Rust test recorded it. */
const OPENING = decodeDammPool(
  new Uint8Array(
    getBase64Encoder().encode(
      golden.vectors.find((one) => one.note === "buy for 0.001 SOL")!.pool
    )
  )
);

describe("what a trade fills for, on the pool's AMM", () => {
  test("on every recorded pool the fee, both quotes and the most that can be sold are DAMM v2's", () => {
    expect(RECORDED_POOLS.length).toBeGreaterThan(10);
    let bought = 0;
    let sold = 0;
    for (const pool of RECORDED_POOLS) {
      expect(feeNumeratorOn(pool)).toBe(feeNumerator(pool));
      const most = maxSellTokens(pool);
      expect(maxSellTokensOn(pool)).toBe(most);
      for (const amount of [...AMOUNTS, most, most + 1n]) {
        const buy = quoteBuyOn(pool, amount);
        const sale = quoteSellOn(pool, amount);
        expect(buy).toEqual(quoteBuy(pool, amount));
        expect(sale).toEqual(quoteSell(pool, amount));
        if (buy) bought += 1;
        if (sale) sold += 1;
      }
    }
    // Not only pools and amounts without a quote.
    expect(bought).toBeGreaterThan(0);
    expect(sold).toBeGreaterThan(0);
  });

  test("a pool whose fee Bench doesn't quote is refused by each of them, as DAMM v2's own refuse it", () => {
    for (const pool of ENABLED_POOLS.map(notBench)) {
      expect(() => feeNumeratorOn(pool)).toThrow("Not a Bench pool");
      expect(() => quoteBuyOn(pool, 1_000_000_000n)).toThrow(
        "Not a Bench pool"
      );
      expect(() => quoteSellOn(pool, 1_000_000n)).toThrow("Not a Bench pool");
      expect(() => maxSellTokensOn(pool)).toThrow("Not a Bench pool");
    }
  });
});

describe("a pool's depth", () => {
  test("DAMM v2's: the pool's virtual SOL at its price, liquidity × √P / 2^128, rounded down", () => {
    // 50.000985 SOL.
    expect(depthOn(OPENING)).toBe(50_000_985_000n);
    for (const pool of RECORDED_POOLS)
      expect(depthOn(pool)).toBe((pool.liquidity * pool.sqrtPrice) >> 128n);
  });

  test("it asks nothing of the fee: a pool Bench doesn't quote has a depth all the same", () => {
    for (const pool of ENABLED_POOLS)
      expect(depthOn(notBench(pool))).toBe(depthOn(pool));
  });

  test("with the fee it gives the size above which wrapping a trade pays a bot, to the lamport", () => {
    for (const pool of RECORDED_POOLS)
      expect(sandwichSize(pool)).toBe(
        (feeNumerator(pool) * ((pool.liquidity * pool.sqrtPrice) >> 128n)) /
          FEE_DENOMINATOR
      );
  });
});
