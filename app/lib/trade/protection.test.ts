/**
 * When a trade goes privately, and the tip it then carries (protection.ts),
 * on pool accounts the program's own test recorded
 * (anchor/programs/bench/tests/fixtures/quote.vectors.json). That a bot's
 * wrap loses below the line and can win well above it:
 * protection.property.test.ts. No network:
 *   bun test --conditions=react-server app/lib/trade/protection.test.ts
 */
import { describe, expect, test } from "bun:test";
import { getBase64Encoder } from "@solana/kit";
import golden from "../../../anchor/programs/bench/tests/fixtures/quote.vectors.json";
import { decodeDammPool, type DammPool } from "../damm-pool";
import {
  JITO_TIP_ACCOUNTS,
  TRADE_MAX_TIP_LAMPORTS,
  TRADE_MIN_TIP_LAMPORTS,
} from "../jito/tip";
import { tokensForProceeds } from "./amounts";
import type { TradeProtectionConfig } from "./config";
import {
  largeTradeFrom,
  protectionFor,
  sandwichSize,
  tipToCount,
} from "./protection";
import { quoteBuy, quoteSell } from "./quote";

const U64_MAX = (1n << 64n) - 1n;

/** A real pool account, as the Rust test recorded it before the trade with that note. */
function poolBefore(note: string): DammPool {
  const vector = golden.vectors.find((one) => one.note === note);
  if (!vector) throw new Error(`No vector "${note}"`);
  return decodeDammPool(new Uint8Array(getBase64Encoder().encode(vector.pool)));
}
/** A launch of the 50 SOL template at its opening price: 50 SOL deep, at the 1.5% fee. */
const OPENING = poolBefore("buy for 0.001 SOL");
/** The same pool after a buy for 1 SOL: someone can sell into it. */
const TRADED = poolBefore("1 SOL: sell half back");
/** The same pool just below the fee schedule's first step, and on it, where the fee is 1.44%. */
const BELOW_STEP = poolBefore("just below step 1: buy for 0.01 SOL");
const AT_STEP = poolBefore("at step 1: buy for 0.01 SOL");
/** Past the schedule's last step, at the 0.36% floor. */
const FLOOR = poolBefore("from the last step: buy for 5,000 SOL");
/** A pool whose fee Bench can't quote: one with DAMM v2's dynamic fee. */
const NOT_BENCH = { ...OPENING, dynamicFee: true };

/** A band as Bench's server could give it: 0.00001 to 0.00009 SOL. */
const BAND: TradeProtectionConfig = {
  tipLowLamports: 10_000n,
  tipHighLamports: 90_000n,
};

/** The pool's virtual SOL at its price, in lamports. */
const depthOf = (pool: DammPool) => (pool.liquidity * pool.sqrtPrice) >> 128n;

describe("the size at which wrapping a trade pays a bot (sandwichSize)", () => {
  test("the fee the pool charges now, times its depth: its virtual SOL at the price", () => {
    // 1.5% of 50.000985 SOL.
    expect(depthOf(OPENING)).toBe(50_000_985_000n);
    expect(sandwichSize(OPENING)).toBe(750_014_775n);
    // 1.5% of 164.015 SOL, and 1.44% of the same depth a price unit higher.
    expect(depthOf(BELOW_STEP)).toBe(164_015_000_001n);
    expect(sandwichSize(BELOW_STEP)).toBe(2_460_225_000n);
    expect(depthOf(AT_STEP)).toBe(164_015_000_002n);
    expect(sandwichSize(AT_STEP)).toBe(2_361_816_000n);
    // 0.36% of 2,216.285 SOL.
    expect(depthOf(FLOOR)).toBe(2_216_285_000_025n);
    expect(sandwichSize(FLOOR)).toBe(7_978_626_000n);
  });

  test("half of it, rounded up, is the least a trade that goes privately moves", () => {
    expect(largeTradeFrom(OPENING)).toBe(375_007_388n);
    expect(largeTradeFrom(BELOW_STEP)).toBe(1_230_112_500n);
    expect(largeTradeFrom(FLOOR)).toBe(3_989_313_000n);
  });

  test("a pool whose fee Bench doesn't quote has none, and nothing on it goes privately", () => {
    expect(() => sandwichSize(NOT_BENCH)).toThrow("Not a Bench pool");
    expect(largeTradeFrom(NOT_BENCH)).toBeNull();
    const quote = quoteBuy(OPENING, 1_000n * 1_000_000_000n)!;
    expect(
      protectionFor({ pool: NOT_BENCH, side: "buy", quote, config: BAND })
    ).toBeNull();
    expect(
      tipToCount({ pool: NOT_BENCH, lamports: quote.amountIn, config: BAND })
    ).toBe(0n);
  });
});

describe("which trades go privately (protectionFor)", () => {
  test("a buy of at least half the size, where the cluster has a band; a lamport less goes the normal way", () => {
    const from = largeTradeFrom(OPENING)!;
    const large = quoteBuy(OPENING, from)!;
    const small = quoteBuy(OPENING, from - 1n)!;
    expect(
      protectionFor({ pool: OPENING, side: "buy", quote: large, config: BAND })
    ).not.toBeNull();
    expect(
      protectionFor({ pool: OPENING, side: "buy", quote: small, config: BAND })
    ).toBeNull();
  });

  test("a sale by the SOL it brings, not by the tokens it sells", () => {
    const from = largeTradeFrom(TRADED)!;
    const tokens = tokensForProceeds(TRADED, from, U64_MAX)!;
    const large = quoteSell(TRADED, tokens)!;
    const small = quoteSell(TRADED, tokens - 1n)!;
    expect(large.amountOut).toBeGreaterThanOrEqual(from);
    expect(small.amountOut).toBeLessThan(from);
    // Its tokens are counted in base units, far more than the line in
    // lamports: they don't decide.
    expect(small.amountIn).toBeGreaterThan(from);
    expect(
      protectionFor({ pool: TRADED, side: "sell", quote: large, config: BAND })
    ).not.toBeNull();
    expect(
      protectionFor({ pool: TRADED, side: "sell", quote: small, config: BAND })
    ).toBeNull();
  });

  test("the line follows the pool: its depth and the fee it charges now", () => {
    // On the first step the fee is lower, and so is the line: 1.2 SOL is
    // large there, and not a price unit below it.
    const quote = (pool: DammPool) => quoteBuy(pool, 1_200_000_000n)!;
    expect(
      protectionFor({
        pool: AT_STEP,
        side: "buy",
        quote: quote(AT_STEP),
        config: BAND,
      })
    ).not.toBeNull();
    expect(
      protectionFor({
        pool: BELOW_STEP,
        side: "buy",
        quote: quote(BELOW_STEP),
        config: BAND,
      })
    ).toBeNull();
  });

  test("without a band every trade goes the normal way, however large", () => {
    const quote = quoteBuy(OPENING, 1_000n * 1_000_000_000n)!;
    expect(
      protectionFor({ pool: OPENING, side: "buy", quote, config: null })
    ).toBeNull();
    expect(
      tipToCount({ pool: OPENING, lamports: quote.amountIn, config: null })
    ).toBe(0n);
  });

  test("a band outside the page's limits sends trades the normal way: a member never tips more than the limit", () => {
    const quote = quoteBuy(OPENING, 1_000n * 1_000_000_000n)!;
    for (const config of [
      { tipLowLamports: TRADE_MIN_TIP_LAMPORTS - 1n, tipHighLamports: 90_000n },
      { tipLowLamports: 10_000n, tipHighLamports: TRADE_MAX_TIP_LAMPORTS + 1n },
      { tipLowLamports: 90_000n, tipHighLamports: 10_000n },
    ]) {
      expect(
        protectionFor({ pool: OPENING, side: "buy", quote, config })
      ).toBeNull();
      expect(
        tipToCount({ pool: OPENING, lamports: quote.amountIn, config })
      ).toBe(0n);
    }
    // The limits themselves are within.
    const widest = {
      tipLowLamports: TRADE_MIN_TIP_LAMPORTS,
      tipHighLamports: TRADE_MAX_TIP_LAMPORTS,
    };
    expect(
      protectionFor({ pool: OPENING, side: "buy", quote, config: widest })
    ).not.toBeNull();
  });
});

describe("the tip a private trade carries", () => {
  const quote = quoteBuy(OPENING, 1_000_000_000n)!;
  const drawn = (random: () => number, config = BAND) =>
    protectionFor({ pool: OPENING, side: "buy", quote, config, random });

  test("an amount at random within the band, both ends included, to one of Jito's eight accounts at random", () => {
    expect(drawn(() => 0)).toEqual({
      tipLamports: 10_000n,
      tipAccount: JITO_TIP_ACCOUNTS[0],
    });
    // 10,000 and half of the band's 80,001 amounts, rounded down.
    expect(drawn(() => 0.5)).toEqual({
      tipLamports: 50_000n,
      tipAccount: JITO_TIP_ACCOUNTS[4],
    });
    expect(drawn(() => 0.999_999_999)).toEqual({
      tipLamports: 90_000n,
      tipAccount: JITO_TIP_ACCOUNTS[7],
    });
    // A random number of 1 stays within the band.
    expect(drawn(() => 1)?.tipLamports).toBe(90_000n);
  });

  test("every amount of the band comes up, about as often as any other, and every account", () => {
    // A small band, and a random number of its own (mulberry32), so the
    // count is the same on every run.
    let state = 20261119;
    const random = () => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
    };
    const band = { tipLowLamports: 1_000n, tipHighLamports: 1_009n };
    const amounts = new Map<bigint, number>();
    const accounts = new Set<string>();
    for (let i = 0; i < 10_000; i++) {
      const tip = drawn(random, band)!;
      amounts.set(tip.tipLamports, (amounts.get(tip.tipLamports) ?? 0) + 1);
      accounts.add(tip.tipAccount);
    }
    expect([...amounts.keys()].sort()).toEqual(
      Array.from({ length: 10 }, (_, i) => 1_000n + BigInt(i))
    );
    for (const count of amounts.values()) {
      expect(count).toBeGreaterThan(850);
      expect(count).toBeLessThan(1_150);
    }
    expect(accounts.size).toBe(JITO_TIP_ACCOUNTS.length);
  });

  test("a band of one amount always tips that amount", () => {
    const one = { tipLowLamports: 25_000n, tipHighLamports: 25_000n };
    for (const random of [0, 0.3, 0.999_999])
      expect(drawn(() => random, one)?.tipLamports).toBe(25_000n);
  });
});

describe("what the page counts before the press (tipToCount)", () => {
  test("the band's high end for a trade that would go privately, nothing for one that wouldn't", () => {
    const from = largeTradeFrom(OPENING)!;
    expect(tipToCount({ pool: OPENING, lamports: from, config: BAND })).toBe(
      90_000n
    );
    expect(
      tipToCount({ pool: OPENING, lamports: from - 1n, config: BAND })
    ).toBe(0n);
  });

  test("never less than the tip drawn at the press", () => {
    const quote = quoteBuy(OPENING, 1_000_000_000n)!;
    const counted = tipToCount({
      pool: OPENING,
      lamports: quote.amountIn,
      config: BAND,
    });
    for (let i = 0; i <= 100; i++) {
      const tip = protectionFor({
        pool: OPENING,
        side: "buy",
        quote,
        config: BAND,
        random: () => i / 101,
      })!;
      expect(tip.tipLamports).toBeLessThanOrEqual(counted);
      expect(tip.tipLamports).toBeGreaterThanOrEqual(BAND.tipLowLamports);
    }
  });
});
