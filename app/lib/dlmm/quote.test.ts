/**
 * The trade quote against Meteora's SDK. spike/scripts/22-dlmm-vectors.ts
 * made up Bench pools in every state one can be in, had the SDK's own
 * client quote buys and sales on each (pool.quoteExactIn, on the accounts'
 * bytes) and wrote down the accounts with what the SDK said
 * (sdk-parity.vectors.json). Here every one of those accounts is read the
 * way a page reads them, and every trade must come out exactly as the SDK
 * quoted it: a fill to the base unit and the lamport, a refusal as no
 * quote. Then what no vector can show, worked out by hand. No network:
 *   bun test --conditions=react-server app/lib/dlmm
 *
 * The SDK says its quote is what the program's swap does. That is held
 * against the program where trades are made on the real one (the
 * program's own tests and the end-to-end tests), not here.
 */
import { describe, expect, test } from "bun:test";
import { marketCapLamports } from "../market/numbers";
import { TOTAL_SUPPLY } from "../launch-template";
import type { TradeQuote } from "../trade/quote";
import { benchPoolOf, type DlmmBenchPool } from "./pool";
import { FEE_DENOMINATOR, MAX_SQRT_PRICE } from "./program";
import {
  feeNumerator,
  feeSharesOf,
  maxSellTokens,
  quoteBuy,
  quoteSell,
} from "./quote";
import { tickAtSqrtPrice } from "./ticks";
import {
  BENCH_STATES,
  STATES,
  VECTORS,
  afterTrade,
  inputOf,
  poolNamed,
  stateNamed,
  type StateVector,
  type TradeVector,
} from "./test-pools";

const SOL = 1_000_000_000n;
const U64_MAX = (1n << 64n) - 1n;
const roundedUp = (a: bigint, b: bigint) => (a + b - 1n) / b;

/** What the SDK said of a trade: a fill, or why there is nothing to quote. */
function expected(
  state: StateVector,
  side: "buy" | "sell",
  trade: TradeVector
): TradeQuote | null {
  // The SDK refuses outright, takes only a part (which the program
  // refuses whole), or fills for nothing (which no page offers).
  if ("error" in trade || trade.amountLeft !== "0" || trade.outAmount === "0")
    return null;
  return {
    side,
    amountIn: BigInt(trade.amountIn),
    amountOut: BigInt(trade.outAmount),
    // The whole fee: the positions' part, Meteora's, the referral's, the
    // partner's.
    feeLamports:
      BigInt(trade.mmFee) +
      BigInt(trade.protocolFee) +
      BigInt(trade.hostFee) +
      BigInt(trade.partnerFee),
    feeNumerator: BigInt(state.sdk.feeNumerator),
    nextSqrtPrice: BigInt(trade.nextSqrtPrice),
  };
}

const tradesOf = (state: StateVector) => [
  ...state.buys.map((trade) => ({ side: "buy" as const, trade })),
  ...state.sells.map((trade) => ({ side: "sell" as const, trade })),
];

const quoteOf = (pool: DlmmBenchPool, side: "buy" | "sell", amount: bigint) =>
  side === "buy" ? quoteBuy(pool, amount) : quoteSell(pool, amount);

describe("trades as Meteora's SDK quotes them", () => {
  test("the vectors hold every kind of trade", () => {
    const all = STATES.flatMap(({ state }) =>
      tradesOf(state).map((entry) => ({ state, ...entry }))
    );
    const count = (is: (entry: (typeof all)[number]) => boolean) =>
      all.filter(is).length;
    expect(all.length).toBeGreaterThan(600);
    const filled = (side: "buy" | "sell") =>
      count(
        (entry) =>
          entry.side === side &&
          expected(entry.state, side, entry.trade) !== null
      );
    expect(filled("buy")).toBeGreaterThan(200);
    expect(filled("sell")).toBeGreaterThan(100);
    // Sales of more than the pool takes, which the program refuses whole.
    expect(
      count(
        ({ side, trade }) =>
          side === "sell" && !("error" in trade) && trade.amountLeft !== "0"
      )
    ).toBeGreaterThan(80);
    // Buys of more than the pool takes: only a pool with next to nothing
    // in it can be bought empty.
    expect(
      count(
        ({ side, trade }) =>
          side === "buy" && !("error" in trade) && trade.amountLeft !== "0"
      )
    ).toBeGreaterThan(3);
    // Trades the SDK fills for nothing.
    expect(
      count(
        ({ trade }) =>
          !("error" in trade) &&
          trade.amountLeft === "0" &&
          trade.outAmount === "0"
      )
    ).toBeGreaterThan(40);
    // Trades the SDK refuses itself.
    expect(count(({ trade }) => "error" in trade)).toBeGreaterThan(5);
    // With and without a referral account.
    expect(count(({ trade }) => trade.referral)).toBeGreaterThan(150);
    expect(count(({ trade }) => !trade.referral)).toBeGreaterThan(300);
    // Both tick spacings.
    expect(new Set(all.map(({ state }) => state.tickSpacing))).toEqual(
      new Set([32, 64])
    );
  });

  test("every trade comes out as the SDK quoted it, or not at all", () => {
    let fills = 0;
    for (const { state, pool } of BENCH_STATES)
      for (const { side, trade } of tradesOf(state)) {
        const quote = quoteOf(pool, side, BigInt(trade.amountIn));
        const at = `${state.name}/${state.tickSpacing}, ${side} of ${trade.amountIn}`;
        expect({ at, quote }).toEqual({
          at,
          quote: expected(state, side, trade),
        });
        if (quote) fills++;
      }
    expect(fills).toBeGreaterThan(300);
  });

  test("a referral account, a partner's share or a launch pool's larger cut changes nothing of what the trader gets", () => {
    // The same pool without a partner's share, with one, and as a launch
    // pool: the same quotes.
    const plain = poolNamed("after-10-sol");
    const shared = poolNamed("with-a-partner-share");
    const launch = poolNamed("as-a-launch-pool");
    expect(shared.partnerFeeBps).toBe(2_000);
    expect(launch.launchPool).toBe(true);
    for (const other of [shared, launch])
      for (const amount of [1n, 1_000_000n, SOL, 1_000n * SOL]) {
        expect(quoteBuy(other, amount)).toEqual(quoteBuy(plain, amount));
        expect(quoteSell(other, amount)).toEqual(quoteSell(plain, amount));
      }
  });

  test("the pool whose swaps are switched off is no pool to quote, as the SDK refuses every trade in it", () => {
    const state = stateNamed("swaps-switched-off");
    expect(benchPoolOf(inputOf(state))).toBeNull();
    for (const { trade } of tradesOf(state))
      expect("error" in trade && trade.error).toBe("InvalidActivationAccess");
    expect(tradesOf(state).length).toBeGreaterThan(8);
  });

  test("the fee is the SDK's at every state", () => {
    const fees = new Set<bigint>();
    for (const { state, pool } of BENCH_STATES) {
      expect(`${state.name}: ${feeNumerator(pool)}`).toBe(
        `${state.name}: ${state.sdk.feeNumerator}`
      );
      fees.add(feeNumerator(pool));
    }
    // The first step, the last and steps between.
    expect(fees.has(15_000_000n)).toBe(true);
    expect(fees.has(14_400_000n)).toBe(true);
    expect(fees.has(3_600_000n)).toBe(true);
    expect(fees.size).toBeGreaterThan(6);
  });

  test("the pool after a trade stands as the SDK says it does", () => {
    let count = 0;
    for (const { state, pool } of BENCH_STATES)
      for (const { side, trade } of tradesOf(state)) {
        const quote = quoteOf(pool, side, BigInt(trade.amountIn));
        if (!quote || "error" in trade) continue;
        const after = afterTrade(pool, quote);
        expect({
          sqrtPrice: after.sqrtPrice,
          tick: after.tickCurrent,
          liquidity: after.activeLiquidity,
        }).toEqual({
          sqrtPrice: BigInt(trade.nextSqrtPrice),
          tick: trade.nextTickId,
          liquidity: BigInt(trade.nextLiquidity),
        });
        count++;
      }
    expect(count).toBeGreaterThan(300);
  });
});

describe("the largest sale", () => {
  test("it is the largest the SDK's quote takes whole, wherever that brings anything", () => {
    let some = 0;
    let none = 0;
    for (const { state, pool } of BENCH_STATES) {
      // The script found the largest amount the SDK's quote takes whole by
      // asking it, and what that sale brings.
      const largest = BigInt(state.sdk.largestSale);
      const brings = BigInt(state.sdk.largestSaleBrings);
      const most = maxSellTokens(pool);
      expect(`${state.name}: ${most}`).toBe(
        `${state.name}: ${brings > 0n ? largest : 0n}`
      );
      if (most === 0n) {
        none++;
        continue;
      }
      some++;
      // It lands exactly on the floor, and one base unit more is refused.
      const quote = quoteSell(pool, most)!;
      expect(quote.nextSqrtPrice).toBe(pool.floor.sqrtPrice);
      expect(quote.amountOut).toBe(brings);
      expect(quoteSell(pool, most + 1n)).toBeNull();
      expect(
        quoteSell(pool, most - 1n)!.nextSqrtPrice > pool.floor.sqrtPrice
      ).toBe(true);
    }
    expect(some).toBeGreaterThan(20);
    expect(none).toBeGreaterThan(5);
  });

  test("it leaves the pool on the floor with nothing active, where nobody can sell and anybody can buy", () => {
    // After a buy of 100 SOL, the largest sale; the vectors hold the pool
    // it leaves ("crossed"), read from the SDK's own result.
    const before = poolNamed("after-100-sol");
    const most = maxSellTokens(before);
    const after = afterTrade(before, quoteSell(before, most)!);
    const crossed = poolNamed("crossed");
    expect({
      sqrtPrice: after.sqrtPrice,
      tick: after.tickCurrent,
      active: after.activeLiquidity,
      liquidity: after.liquidity,
    }).toEqual({
      sqrtPrice: crossed.sqrtPrice,
      tick: crossed.tickCurrent,
      active: crossed.activeLiquidity,
      liquidity: crossed.liquidity,
    });
    expect(crossed.sqrtPrice).toBe(crossed.floor.sqrtPrice);
    expect(crossed.tickCurrent).toBe(crossed.floor.tick - 1);
    expect(crossed.activeLiquidity).toBe(0n);

    expect(maxSellTokens(crossed)).toBe(0n);
    for (const tokens of [1n, 1_000_000n, 10n ** 12n, U64_MAX])
      expect(quoteSell(crossed, tokens)).toBeNull();
    // A buy brings back the range's liquidity: it fills exactly as on the
    // pool as launched.
    const fresh = poolNamed("fresh");
    for (const lamports of [2n, 1_000n, SOL, 1_000n * SOL])
      expect(quoteBuy(crossed, lamports)).toEqual(quoteBuy(fresh, lamports));
  });

  test("on the floor it is 0: as launched, after a pull, after the largest sale", () => {
    for (const name of ["fresh", "after-a-pull", "crossed", "one-token"]) {
      const pool = poolNamed(name);
      expect(pool.sqrtPrice).toBe(pool.floor.sqrtPrice);
      expect(maxSellTokens(pool)).toBe(0n);
      expect(quoteSell(pool, 1n)).toBeNull();
      expect(quoteBuy(pool, SOL)).not.toBeNull();
    }
  });

  test("a hair above the floor a sale can bring nothing yet", () => {
    // 1,000 lamports bought from the floor: 985 lamports are in the range.
    const pool = poolNamed("crossed-then-1000-lamports");
    const most = maxSellTokens(pool);
    expect(most).toBe(
      BigInt(stateNamed("crossed-then-1000-lamports").sdk.largestSale)
    );
    expect(quoteSell(pool, most)!.amountOut).toBe(969n);
    // A lamport's worth of tokens brings a lamport that is all fee.
    expect(quoteSell(pool, 300n)).toBeNull();
  });
});

describe("the tick arrays a quote is good for", () => {
  test("the SDK's quote skips a tick array it doesn't need, and needs the others in order", () => {
    // The pure quote, given other tick arrays than it would pick.
    const of = (state: string, side: string, named: string) => {
      const found = VECTORS.namedTickArrays.find(
        (entry) =>
          entry.state === state && entry.side === side && entry.named === named
      );
      if (!found) throw new Error(`no case ${state} ${side} [${named}]`);
      return found;
    };
    const filled = (entry: ReturnType<typeof of>) =>
      !("error" in entry) && entry.amountLeft === "0";

    // A buy that names both arrays fills on either side of the floor
    // array's end, exactly as with the arrays the SDK picks.
    const past = of("past-the-floor-array", "buy", "floor top");
    expect(filled(past)).toBe(true);
    expect(past).toMatchObject({
      ...of("past-the-floor-array", "buy", "top"),
      named: "floor top",
    });
    expect(filled(of("last-tick-of-the-floor-array", "buy", "floor top"))).toBe(
      true
    );
    // Naming the top's alone while the price is still in the floor's
    // array, or the two the wrong way round, fills nothing.
    expect(filled(of("last-tick-of-the-floor-array", "buy", "top"))).toBe(
      false
    );
    expect(filled(of("last-tick-of-the-floor-array", "buy", "top floor"))).toBe(
      false
    );
    // A sale needs the floor's array, and takes no notice of the top's.
    for (const named of ["floor", "top floor", "floor top"])
      expect(filled(of("after-10-sol", "sell", named))).toBe(true);
    expect(filled(of("after-10-sol", "sell", "top"))).toBe(false);
    // A buy on a pool crossed below the floor needs both.
    expect(filled(of("crossed", "buy", "floor top"))).toBe(true);
    expect(filled(of("crossed", "buy", "floor"))).toBe(false);
    expect(filled(of("crossed", "buy", "top"))).toBe(false);
  });

  test("the app's quote is the SDK's with the arrays the app names", () => {
    for (const entry of VECTORS.namedTickArrays) {
      const state = stateNamed(entry.state, entry.tickSpacing);
      const pool = poolNamed(entry.state, entry.tickSpacing);
      const picked =
        entry.side === "buy"
          ? state.sdk.buyTickArrays
          : state.sdk.sellTickArrays;
      const names = {
        floor: pool.floor.tickArrayIndex,
        top: pool.top.tickArrayIndex,
      };
      const named = entry.named
        .split(" ")
        .map((which) => names[which as "floor" | "top"])
        .join(" ");
      if (named !== picked || "error" in entry) continue;
      const quote = quoteOf(
        pool,
        entry.side as "buy" | "sell",
        BigInt(entry.amountIn)
      );
      expect(quote?.amountOut).toBe(BigInt(entry.outAmount));
      expect(quote?.nextSqrtPrice).toBe(BigInt(entry.nextSqrtPrice));
    }
  });
});

describe("a quote by hand", () => {
  // 100 SOL at tick spacing 32, as launched: the whole supply from the
  // floor up.
  const fresh = poolNamed("fresh");
  const L = fresh.liquidity;
  const F = fresh.floor.sqrtPrice;

  test("the price as a market cap: the floor's is the start's 100.017488818 SOL, and twice the sqrt price is four times it, rounded down", () => {
    const start = marketCapLamports(F, TOTAL_SUPPLY);
    expect(start).toBe(100_017_488_818n);
    const doubled = marketCapLamports(2n * F, TOTAL_SUPPLY);
    expect(doubled <= 4n * start + 4n && 4n * start - doubled <= 4n).toBe(true);
    // As the pool's own figures give it: the supply at the price, in lamports.
    expect(start).toBe((TOTAL_SUPPLY * F * F) >> 128n);
  });

  test("a quote names the trade it is for", () => {
    const buy = quoteBuy(fresh, SOL)!;
    expect(buy.side).toBe("buy");
    expect(buy.amountIn).toBe(SOL);
    expect(buy.feeNumerator).toBe(15_000_000n);
    expect(buy.feeLamports).toBe(15_000_000n);
    expect(buy.nextSqrtPrice > fresh.sqrtPrice).toBe(true);
    const sell = quoteSell(afterTrade(fresh, buy), buy.amountOut)!;
    expect(sell.side).toBe("sell");
    expect(sell.amountIn).toBe(buy.amountOut);
    expect(sell.feeNumerator).toBe(15_000_000n);
    expect(sell.nextSqrtPrice < buy.nextSqrtPrice).toBe(true);
  });

  test("a buy of 1 SOL from the floor", () => {
    expect(L).toBe(1_449_264_387_631n);
    expect(F).toBe(1_273_057_583_493_198_633n);
    const quote = quoteBuy(fresh, SOL)!;
    // 1.5% of it is the fee; the rest moves the price.
    expect(quote.feeNumerator).toBe(15_000_000n);
    expect(quote.feeLamports).toBe(15_000_000n);
    const next = F + (985_000_000n << 64n) / L;
    expect(quote.nextSqrtPrice).toBe(next);
    expect(quote.amountOut).toBe(((L << 64n) * (next - F)) / (F * next));
    // About 204.8 tokens for a SOL, at about 0.00000476 SOL a token.
    expect(quote.amountOut).toBe(204_796_933_639n);
  });

  test("the sale of what it bought brings a little less than was paid for it", () => {
    const bought = quoteBuy(fresh, SOL)!;
    const pool = afterTrade(fresh, bought);
    const sale = quoteSell(pool, bought.amountOut)!;
    // The range holds the buy's 0.985 SOL; the sale takes all but a
    // lamport of it out and pays 1.5% of that as its fee.
    const gross = sale.amountOut + sale.feeLamports;
    expect(gross).toBe(984_999_999n);
    expect(sale.feeLamports).toBe(
      roundedUp(gross * 15_000_000n, FEE_DENOMINATOR)
    );
    expect(sale.amountOut).toBe(970_224_999n);
    // It doesn't quite reach the floor: one base unit more does.
    expect(sale.nextSqrtPrice > F).toBe(true);
    expect(maxSellTokens(pool)).toBe(bought.amountOut + 1n);
  });

  test("the fee is that of the price before the trade, for the whole trade", () => {
    // From the floor, 10,000 SOL crosses every step of the schedule and
    // pays the first step's 1.5% on all of it.
    const quote = quoteBuy(fresh, 10_000n * SOL)!;
    expect(quote.feeLamports).toBe(150n * SOL);
    const after = afterTrade(fresh, quote);
    expect(feeNumerator(after)).toBe(3_600_000n);
    // From there a buy pays 0.36%.
    expect(quoteBuy(after, SOL)!.feeLamports).toBe(3_600_000n);
  });

  test("a buy too small for a base unit, or all fee, is no trade", () => {
    // 1 lamport: its fee, rounded up, is the lamport.
    expect(quoteBuy(fresh, 1n)).toBeNull();
    // 2 lamports buy 209 base units.
    expect(quoteBuy(fresh, 2n)!.amountOut).toBe(209n);
    // At a price of 2^80 a base unit costs 2^32 lamports.
    const dear = poolNamed("one-token-below-the-top");
    expect(quoteBuy(dear, 1_000n)).toBeNull();
  });

  test("no trade of nothing, of less, or of more than a u64", () => {
    const pool = poolNamed("after-10-sol");
    for (const amount of [0n, -1n, U64_MAX + 1n]) {
      expect(quoteBuy(pool, amount)).toBeNull();
      expect(quoteSell(pool, amount)).toBeNull();
    }
    expect(quoteBuy(pool, U64_MAX)).not.toBeNull();
  });

  test("a pool that can be bought empty: exactly the range and not a lamport more", () => {
    // A pool that holds one token. The script found the largest buy the
    // SDK's quote takes whole: about 300,612 SOL.
    const state = stateNamed("one-token");
    const small = poolNamed("one-token");
    const most = BigInt(state.sdk.largestBuy);
    expect(most).toBe(300_611_651_475_418n);
    // It takes the price to the very top, for every token the range holds.
    const last = quoteBuy(small, most)!;
    expect(last.nextSqrtPrice).toBe(small.top.sqrtPrice);
    expect(last.amountOut).toBe(999_991n);
    expect(quoteBuy(small, most + 1n)).toBeNull();
    expect(quoteBuy(small, U64_MAX)).toBeNull();
    const short = quoteBuy(small, most - 1n)!;
    expect(short.nextSqrtPrice < small.top.sqrtPrice).toBe(true);

    // The vectors hold the pool it leaves, read from the SDK's own result.
    const emptied = poolNamed("one-token-bought-empty");
    const after = afterTrade(small, last);
    expect({
      sqrtPrice: after.sqrtPrice,
      tick: after.tickCurrent,
      active: after.activeLiquidity,
    }).toEqual({
      sqrtPrice: emptied.top.sqrtPrice,
      tick: emptied.top.tick,
      active: 0n,
    });
    expect(emptied.liquidity).toBe(small.liquidity);
    // Bought empty, there is nothing to buy, and all of it to sell.
    for (const lamports of [1n, SOL, U64_MAX])
      expect(quoteBuy(emptied, lamports)).toBeNull();
    expect(maxSellTokens(emptied)).toBe(
      BigInt(stateNamed("one-token-bought-empty").sdk.largestSale)
    );
  });

  test("a pool whose price says less than its floor: a buy starts from the floor, and nobody can sell", () => {
    // No Bench pool gets here: nothing is ever below a floor. The SDK's
    // quote has an answer all the same, and it is the fresh pool's.
    const below = poolNamed("below-the-floor");
    const fresh = poolNamed("fresh");
    expect(below.sqrtPrice < below.floor.sqrtPrice).toBe(true);
    expect(below.tickCurrent).toBe(below.floor.tick - 1);
    expect(below.activeLiquidity).toBe(0n);
    for (const lamports of [2n, 1_000_000n, SOL, 1_000n * SOL])
      expect(quoteBuy(below, lamports)).toEqual(quoteBuy(fresh, lamports));
    expect(maxSellTokens(below)).toBe(0n);
    for (const tokens of [1n, 10n ** 9n, U64_MAX])
      expect(quoteSell(below, tokens)).toBeNull();
  });

  test("a pool whose price says more than its top: a sale starts from the top, and nobody can buy", () => {
    // No Bench pool gets here either: the buy that empties a range stops
    // at the top's price. The SDK's quote answers as for that pool.
    const above = poolNamed("above-the-top");
    const emptied = poolNamed("one-token-bought-empty");
    expect(above.sqrtPrice > above.top.sqrtPrice).toBe(true);
    expect(above.tickCurrent).toBe(above.top.tick + 3);
    expect(above.activeLiquidity).toBe(0n);
    const most = maxSellTokens(above);
    expect(most).toBe(BigInt(stateNamed("above-the-top").sdk.largestSale));
    expect(most).toBe(maxSellTokens(emptied));
    for (const tokens of [1n, 1_000n, most])
      expect(quoteSell(above, tokens)).toEqual(quoteSell(emptied, tokens)!);
    expect(quoteSell(above, most + 1n)).toBeNull();
    for (const lamports of [1n, SOL, U64_MAX])
      expect(quoteBuy(above, lamports)).toBeNull();
  });

  test("the largest sale from above the top is the one from the top, also where a base unit hangs on it", () => {
    // A liquidity for which the same formula from the highest price there
    // is would say one base unit more than from the top's. That sale would
    // not be taken whole: the swap starts from the top's price.
    const liquidity = 3_999_999_787n;
    const atTop = { ...poolNamed("one-token-bought-empty"), liquidity };
    const sqrtPrice = MAX_SQRT_PRICE - 1n;
    const above = {
      ...atTop,
      sqrtPrice,
      tickCurrent: tickAtSqrtPrice(sqrtPrice),
    };
    expect(above.tickCurrent > above.top.tick).toBe(true);
    const toFloorFrom = (price: bigint) =>
      roundedUp(
        (liquidity << 64n) * (price - atTop.floor.sqrtPrice),
        atTop.floor.sqrtPrice * price
      );
    expect(toFloorFrom(atTop.top.sqrtPrice)).toBe(57_960_435_821n);
    expect(toFloorFrom(sqrtPrice)).toBe(57_960_435_822n);

    expect(maxSellTokens(atTop)).toBe(57_960_435_821n);
    expect(maxSellTokens(above)).toBe(57_960_435_821n);
    const sale = quoteSell(above, 57_960_435_821n)!;
    expect(sale).toEqual(quoteSell(atTop, 57_960_435_821n)!);
    expect(sale.nextSqrtPrice).toBe(above.floor.sqrtPrice);
    expect(quoteSell(above, 57_960_435_822n)).toBeNull();
  });
});

describe("the largest buy", () => {
  test("is the largest the SDK's quote takes whole: any amount, but in a pool that can be bought empty", () => {
    const bounded: string[] = [];
    for (const { state, pool } of BENCH_STATES) {
      const most = BigInt(state.sdk.largestBuy);
      if (most === U64_MAX) {
        expect(quoteBuy(pool, U64_MAX)).not.toBeNull();
        continue;
      }
      bounded.push(state.name);
      expect(quoteBuy(pool, most + 1n)).toBeNull();
      // Nothing at all once the pool is bought empty.
      if (most === 0n) continue;
      const last = quoteBuy(pool, most);
      // Next to the top a lamport or two can buy nothing: no quote then.
      if (last) expect(last.nextSqrtPrice).toBe(pool.top.sqrtPrice);
    }
    expect(bounded).toEqual([
      "one-token",
      "one-token-below-the-top",
      "one-token-bought-empty",
      "above-the-top",
    ]);
  });
});

describe("who gets the fee of a quoted trade", () => {
  test("every filled trade: the parts the SDK gives the position, Meteora, the referral and the partner", () => {
    let count = 0;
    let referrals = 0;
    let partners = 0;
    for (const { state, pool } of BENCH_STATES)
      for (const { side, trade } of tradesOf(state)) {
        const quote = quoteOf(pool, side, BigInt(trade.amountIn));
        if (!quote || "error" in trade) continue;
        const shares = feeSharesOf(pool, quote, trade.referral);
        expect({
          state: state.name,
          amountIn: trade.amountIn,
          ...shares,
        }).toEqual({
          state: state.name,
          amountIn: trade.amountIn,
          positions: BigInt(trade.mmFee),
          meteora: BigInt(trade.protocolFee),
          referral: BigInt(trade.hostFee),
          partner: BigInt(trade.partnerFee),
        });
        expect(
          shares.positions + shares.meteora + shares.referral + shares.partner
        ).toBe(quote.feeLamports);
        count++;
        if (shares.referral > 0n) referrals++;
        if (shares.partner > 0n) partners++;
      }
    expect(count).toBeGreaterThan(300);
    expect(referrals).toBeGreaterThan(50);
    expect(partners).toBeGreaterThan(3);
  });

  test("on a trade made on Bench, 4% of the fee goes to Bench's referral account and 80% to the position: a Bench pool is a launch pool", () => {
    const pool = poolNamed("as-a-launch-pool");
    expect(pool.launchPool).toBe(true);
    const quote = quoteBuy(pool, 100n * SOL)!;
    expect(quote.feeLamports).toBe(1_500_000_000n);
    expect(feeSharesOf(pool, quote, true)).toEqual({
      positions: 1_200_000_000n,
      meteora: 240_000_000n,
      referral: 60_000_000n,
      partner: 0n,
    });
    expect(feeSharesOf(pool, quote, false)).toEqual({
      positions: 1_200_000_000n,
      meteora: 300_000_000n,
      referral: 0n,
      partner: 0n,
    });
    // The same pool as one created through a config, which Bench's aren't:
    // Meteora's cut is a tenth there, so a referral account gets 2%.
    const throughConfig = poolNamed("after-10-sol");
    expect(throughConfig.launchPool).toBe(false);
    expect(quoteBuy(throughConfig, 100n * SOL)).toEqual(quote);
    expect(feeSharesOf(throughConfig, quote, true)).toEqual({
      positions: 1_350_000_000n,
      meteora: 120_000_000n,
      referral: 30_000_000n,
      partner: 0n,
    });
    expect(feeSharesOf(throughConfig, quote, false)).toEqual({
      positions: 1_350_000_000n,
      meteora: 150_000_000n,
      referral: 0n,
      partner: 0n,
    });
  });
});
