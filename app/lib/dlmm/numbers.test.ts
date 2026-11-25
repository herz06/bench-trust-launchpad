/**
 * A live token's numbers from its DLMM Pro pool, against Meteora's SDK: the
 * SOL in the position of every made-up Bench pool is what the SDK's
 * getAmountsFromLiquidity pays out for a removal of it
 * (sdk-parity.vectors.json, written by spike/scripts/22-dlmm-vectors.ts).
 * No network:
 *   bun test --conditions=react-server app/lib/dlmm
 */
import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import { TOTAL_SUPPLY } from "../launch-template";
import {
  marketCapLamports,
  priceSol,
  tokenMarketCapLamports,
} from "../market/numbers";
import RECORDED from "../../../anchor/programs/bench/tests/fixtures/dlmm.vectors.json";
import { propertyOptions } from "../property-testing";
import {
  nobodyCanSell,
  onTheFloor,
  positionLamports,
  pullLamports,
} from "./numbers";
import { maxSellTokens, quoteBuy, quoteSell } from "./quote";
import {
  BENCH_STATES,
  STATES,
  VECTORS,
  afterTrade,
  movedPoolArb,
  poolNamed,
} from "./test-pools";

const SOL = 1_000_000_000n;

describe("the SOL in the position", () => {
  test("every made-up Bench pool: what the SDK pays out for a removal", () => {
    let some = 0;
    for (const { state, pool } of BENCH_STATES) {
      const { holds } = state.sdk;
      if ("error" in holds) throw new Error(`${state.name}: no figure`);
      expect(`${state.name}: ${positionLamports(pool)}`).toBe(
        `${state.name}: ${holds.amountY}`
      );
      if (holds.amountY !== "0") some++;
    }
    expect(some).toBeGreaterThan(20);
  });

  test("on the floor the position is all tokens", () => {
    for (const name of ["fresh", "crossed", "after-a-pull", "one-token"]) {
      const pool = poolNamed(name);
      expect(positionLamports(pool)).toBe(0n);
      expect(onTheFloor(pool)).toBe(true);
      expect(nobodyCanSell(pool)).toBe(true);
    }
  });

  test("it is what was paid in, less the fees: by hand after one buy", () => {
    // 100 SOL bought from the floor: 1.5 SOL of fee, and the rest in the
    // range, less a lamport of rounding.
    const pool = poolNamed("after-100-sol");
    expect(positionLamports(pool)).toBe(98_499_999_999n);
    expect(onTheFloor(pool)).toBe(false);
    expect(nobodyCanSell(pool)).toBe(false);
    expect(positionLamports(pool)).toBe(
      (pool.liquidity * (pool.sqrtPrice - pool.floor.sqrtPrice)) >> 64n
    );
  });

  test("a pool bought empty holds the SOL of the whole range", () => {
    const pool = poolNamed("one-token-bought-empty");
    expect(positionLamports(pool)).toBe(
      (pool.liquidity * (pool.top.sqrtPrice - pool.floor.sqrtPrice)) >> 64n
    );
    expect(positionLamports(pool)).toBe(296_102_476_703_285n);
    expect(onTheFloor(pool)).toBe(false);
    // And no more where the price says more than the top's, which no
    // Bench pool gets to.
    const above = poolNamed("above-the-top");
    expect(above.sqrtPrice > above.top.sqrtPrice).toBe(true);
    expect(positionLamports(above)).toBe(positionLamports(pool));
  });

  test("a pool whose price says less than its floor holds no SOL, and nobody can sell", () => {
    // No Bench pool gets there: nothing is ever below a floor.
    const below = poolNamed("below-the-floor");
    expect(below.sqrtPrice < below.floor.sqrtPrice).toBe(true);
    expect(positionLamports(below)).toBe(0n);
    expect(onTheFloor(below)).toBe(true);
    expect(nobodyCanSell(below)).toBe(true);
  });

  test("it rises with every buy by no more than was paid, and the largest sale takes all of it", () => {
    fc.assert(
      fc.property(
        movedPoolArb,
        fc.bigInt({ min: 1n, max: 10n ** 13n }),
        (pool, lamports) => {
          const quote = quoteBuy(pool, lamports);
          if (!quote) return;
          const after = afterTrade(pool, quote);
          const added = positionLamports(after) - positionLamports(pool);
          expect(added <= lamports - quote.feeLamports).toBe(true);
          expect(added >= 0n).toBe(true);
          const most = maxSellTokens(after);
          if (most === 0n || most >= (1n << 64n) - 1n) return;
          const sale = quoteSell(after, most)!;
          expect(sale.amountOut + sale.feeLamports).toBe(
            positionLamports(after)
          );
        }
      ),
      propertyOptions()
    );
  });
});

describe("nobody can sell", () => {
  test("on the floor, and a hair above it where a sale would bring nothing", () => {
    // 1 lamport above nothing: the range holds too little to pay anything.
    const fresh = poolNamed("fresh");
    const hair = afterTrade(fresh, quoteBuy(fresh, 2n)!);
    expect(onTheFloor(hair)).toBe(false);
    expect(positionLamports(hair)).toBe(0n);
    expect(nobodyCanSell(hair)).toBe(true);
    // 1,000 lamports in: 985 in the range, of which a sale brings 969.
    const more = poolNamed("crossed-then-1000-lamports");
    expect(positionLamports(more)).toBe(984n);
    expect(nobodyCanSell(more)).toBe(false);
  });

  test("it is so exactly where the largest sale is nothing", () => {
    for (const { pool } of BENCH_STATES)
      expect(nobodyCanSell(pool)).toBe(maxSellTokens(pool) === 0n);
  });

  test("the floor is the pool's own, whatever the template says now", () => {
    // A pool made in pools of tick spacing 64 sits on its own floor, below
    // the one tick spacing 32 puts nearest the same 100 SOL.
    const at64 = poolNamed("fresh", 64);
    const at32 = poolNamed("fresh");
    expect(at64.floor.sqrtPrice < at32.floor.sqrtPrice).toBe(true);
    expect(onTheFloor(at64)).toBe(true);
    expect(nobodyCanSell(at64)).toBe(true);
    // At the other one's floor it is above its own, and the other one, at
    // this one's floor, below its own: on it.
    expect(onTheFloor({ ...at64, sqrtPrice: at32.floor.sqrtPrice })).toBe(
      false
    );
    expect(onTheFloor({ ...at32, sqrtPrice: at64.floor.sqrtPrice })).toBe(true);
  });
});

describe("the price and the market cap need nothing of DLMM Pro's", () => {
  test("a DLMM Pro pool's price is read the market's own way (market/numbers.ts): the template's numbers come out", () => {
    // 100 SOL at tick spacing 32 starts at 100.017488818 SOL of market cap.
    const fresh = poolNamed("fresh");
    const template = VECTORS.templates[0];
    expect(tokenMarketCapLamports(fresh.sqrtPrice)).toBe(
      BigInt(template.snappedStartingMarketCap)
    );
    expect(tokenMarketCapLamports(fresh.sqrtPrice)).toBe(100_017_488_818n);
    expect(marketCapLamports(fresh.sqrtPrice, TOTAL_SUPPLY)).toBe(
      100_017_488_818n
    );
    // 0.00000476... SOL a token.
    expect(priceSol(fresh.sqrtPrice)).toBe("0.000004762737562");
    // And at tick spacing 64 at 99.697960348 SOL.
    expect(tokenMarketCapLamports(poolNamed("fresh", 64).sqrtPrice)).toBe(
      99_697_960_348n
    );
    // After a buy of 1,000 SOL the market cap is far above what was paid
    // in: the price is that of the last token bought.
    expect(
      tokenMarketCapLamports(poolNamed("after-1000-sol").sqrtPrice) >
        10_000n * SOL
    ).toBe(true);
  });
});

describe("what a pull would pay, at every state the SDK worked out", () => {
  /** The recorded run's order (anchor/programs/bench/tests/fixtures/dlmm.vectors.json): 0.001 SOL. */
  const ORDER_LAMPORTS = BigInt(RECORDED.template.orderLamports);
  /**
   * What fills the order at `floor`, and the pull's own sale: half of what
   * the order takes there, by the settings' rule (bench-settings.ts).
   */
  const orderAt = (floor: bigint) => {
    const price = floor * floor;
    const fills = ((ORDER_LAMPORTS << 128n) + price - 1n) / price;
    return { fills, saleTokens: (ORDER_LAMPORTS << 128n) / price / 2n };
  };

  test("held against the SDK's figures for all 42 states, at both tick spacings, with an empty vault and a full one", () => {
    expect(VECTORS.states).toHaveLength(42);
    expect(new Set(VECTORS.states.map((state) => state.tickSpacing))).toEqual(
      new Set([32, 64])
    );
    // The rule gives the recorded template's sale at its floor.
    expect(orderAt(poolNamed("fresh").floor.sqrtPrice).saleTokens).toBe(
      BigInt(RECORDED.template.orderSaleTokens)
    );
    let paying = 0;
    for (const { state, pool } of STATES) {
      const at = `${state.name} at ${state.tickSpacing}`;
      // A pool that isn't Bench's has no figure: the market reads none.
      if (!pool) continue;
      const { holds, sqrtPrice, feeNumerator } = state.sdk;
      if ("error" in holds) throw new Error(`${at}: no figure`);
      const floor = pool.floor.sqrtPrice;
      const { fills, saleTokens } = orderAt(floor);
      for (const vaultTokens of [0n, 1_000_000_000_000n]) {
        const got = pullLamports(pool, {
          vaultTokens,
          orderLamports: ORDER_LAMPORTS,
          orderSaleTokens: saleTokens,
        });
        // The SDK's removal of the position (getAmountsFromLiquidity), its
        // fee at the price before the pull, and the program's own rule.
        const held = BigInt(holds.amountY);
        let want: bigint;
        if (pool.opened || BigInt(sqrtPrice) <= floor) want = 0n;
        else if (held < 2n * ORDER_LAMPORTS) want = 0n;
        else {
          const half = (vaultTokens + BigInt(holds.amountX)) / 2n;
          const sale = saleTokens < half ? saleTokens : half;
          if (sale <= 0n) want = held;
          else {
            const paid =
              sale >= fills ? ORDER_LAMPORTS : (floor * floor * sale) >> 128n;
            const fee =
              (paid * BigInt(feeNumerator) + 999_999_999n) / 1_000_000_000n;
            // Meteora keeps half the fee of an order's fill.
            want = held - (fee * 5_000n) / 10_000n;
          }
        }
        expect(`${at}, vault ${vaultTokens}: ${got}`).toBe(
          `${at}, vault ${vaultTokens}: ${want}`
        );
        if (want > 0n) paying++;
      }
    }
    expect(paying).toBeGreaterThan(20);
  });
});
