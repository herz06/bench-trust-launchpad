import { describe, expect, test } from "bun:test";
import {
  HOUR_SECONDS,
  hourOf,
  hourRates,
  tradeAmountLabel,
  tradeHours,
  tradeUsdRate,
} from "./hour-rates";
import type { MarketTrade } from "./types";

/** The hour the tests are in, 2026-11-18 12:00 UTC, in unix seconds. */
const NOW_HOUR = 1_795_003_200;
const H = 3_600;
/** The hour `n` hours before the tests' hour (−1: the one after it). */
const ago = (n: number) => NOW_HOUR - n * H;
/** The page's `readAt`: half past. */
const NOW = NOW_HOUR + 1_800;
/** The rate the page has for now (the token's answer's `solUsd`). */
const LIVE = { usd: 200, asOf: NOW - 10, stale: false };

const trade = (at: number | null, lamports = "6000000"): MarketTrade => ({
  signature: `sig${at}`,
  ordinal: 0,
  at,
  side: "buy",
  amount: { sol: "0.006000000", lamports },
  tokens: "4883429968",
  trader: { wallet: "7T4JaAi5yCMTo3oZ7WT8q6MuMpdjG7qWmfzNkZKvVn7a" },
});

describe("an hour", () => {
  test("is named by its start, in unix seconds: a whole hour of UTC", () => {
    expect(HOUR_SECONDS).toBe(3_600);
    expect(new Date(NOW_HOUR * 1000).toISOString()).toBe(
      "2026-11-18T12:00:00.000Z"
    );
    expect(hourOf(NOW_HOUR)).toBe(NOW_HOUR);
    expect(hourOf(NOW_HOUR + 1)).toBe(NOW_HOUR);
    expect(hourOf(NOW_HOUR + 3_599)).toBe(NOW_HOUR);
    expect(hourOf(NOW_HOUR + 3_600)).toBe(NOW_HOUR + 3_600);
    expect(hourOf(NOW_HOUR - 1)).toBe(NOW_HOUR - 3_600);
    expect(hourOf(NOW_HOUR + 1_799.5)).toBe(NOW_HOUR);
  });
});

describe("the hours a page asks for", () => {
  test("those of its trades that have a time, each once, oldest first", () => {
    const trades = [
      ago(0) + 59,
      ago(0) + 1,
      ago(2) + 3_599,
      null,
      ago(5),
      ago(2),
    ].map((at) => trade(at));
    expect(tradeHours(trades)).toEqual([ago(5), ago(2), ago(0)]);
    for (const none of [[], null, undefined])
      expect(tradeHours(none)).toEqual([]);
    // What isn't a time has no hour.
    const odd = [0, -5, 1.5, NaN, Infinity, "1795003200", null, undefined];
    expect(
      tradeHours(odd.map((at) => ({ at }) as Pick<MarketTrade, "at">))
    ).toEqual([]);
  });
});

describe("the route's answer as rates", () => {
  test("by hour; none without an answer, and none for what isn't an hour with a rate", () => {
    const rates = hourRates({
      hours: [
        { at: ago(2), usd: 151.5 },
        { at: ago(1), usd: 152 },
      ],
    });
    expect([...rates]).toEqual([
      [ago(2), 151.5],
      [ago(1), 152],
    ]);
    expect(hourRates(null).size).toBe(0);
    expect(hourRates(undefined).size).toBe(0);
    const odd = [
      { at: ago(2) + 1, usd: 151 },
      { at: 0, usd: 151 },
      { at: ago(2), usd: 0 },
      { at: ago(2), usd: -1 },
      { at: ago(2), usd: NaN },
      { at: ago(2), usd: Infinity },
      { at: ago(2), usd: "151" },
      null,
    ];
    expect(
      hourRates({ hours: odd as unknown as Array<{ at: number; usd: number }> })
        .size
    ).toBe(0);
  });
});

describe("the rate a trade's amount is shown at", () => {
  const rates = new Map([
    [ago(3), 151],
    [ago(1), 152],
  ]);
  const none = new Map<number, number>();

  test("its hour's price, where Bench has it, whatever the rate for now", () => {
    expect(tradeUsdRate(ago(3) + 1_234, rates, LIVE, NOW)).toBe(151);
    expect(tradeUsdRate(ago(1), rates, LIVE, NOW)).toBe(152);
    expect(tradeUsdRate(ago(1) + 3_599, rates, null, NOW)).toBe(152);
  });

  test("a trade of the current or the previous hour without its price yet: the rate for now, where the page has one", () => {
    expect(tradeUsdRate(ago(0) + 600, none, LIVE, NOW)).toBe(200);
    expect(tradeUsdRate(ago(1), none, LIVE, NOW)).toBe(200);
    expect(tradeUsdRate(ago(1) + 600, none, LIVE, NOW)).toBe(200);
    // "Later" than the page's time: of the current hour.
    expect(tradeUsdRate(ago(-1) + 5, none, LIVE, NOW)).toBe(200);
    // No rates yet at all.
    expect(tradeUsdRate(ago(0) + 600, null, LIVE, NOW)).toBe(200);
    // Without a rate for now: none.
    expect(tradeUsdRate(ago(0) + 600, none, null, NOW)).toBeNull();
    expect(tradeUsdRate(ago(0) + 600, none, undefined, NOW)).toBeNull();
  });

  test("an older trade without its hour's price is never put at today's rate: none, and the amount shows in SOL", () => {
    // The last second of the hour before the previous one.
    expect(tradeUsdRate(ago(1) - 1, none, LIVE, NOW)).toBeNull();
    expect(tradeUsdRate(ago(2), rates, LIVE, NOW)).toBeNull();
    expect(tradeUsdRate(ago(500), rates, LIVE, NOW)).toBeNull();
    // An hour on, the previous hour is the one that was current.
    expect(tradeUsdRate(ago(1) + 600, none, LIVE, NOW + H)).toBeNull();
    expect(tradeUsdRate(ago(0) + 600, none, LIVE, NOW + H)).toBe(200);
  });

  test("a trade without a time has none; what isn't a rate is none", () => {
    expect(tradeUsdRate(null, rates, LIVE, NOW)).toBeNull();
    for (const bad of [0, -1, NaN, Infinity, "200", null]) {
      const odd = bad as unknown as number;
      expect(
        tradeUsdRate(ago(0), new Map([[ago(0), odd]]), { usd: odd }, NOW)
      ).toBeNull();
    }
    // A kept price that isn't one gives way to the rate for now, for a recent trade.
    expect(tradeUsdRate(ago(0), new Map([[ago(0), 0]]), LIVE, NOW)).toBe(200);
    // A page time that isn't one: no trade is recent.
    expect(tradeUsdRate(ago(0), null, LIVE, NaN)).toBeNull();
  });
});

describe("a trade's amount as its row shows it", () => {
  test("dollars at its rate, to the cent, and the SOL in brackets", () => {
    expect(tradeAmountLabel({ lamports: "6000000" }, 200)).toBe(
      "$1.20 (0.006 SOL)"
    );
    expect(tradeAmountLabel({ lamports: "11817359" }, 163.42)).toBe(
      "$1.93 (0.011 SOL)"
    );
    expect(tradeAmountLabel({ lamports: "150000000000" }, 84.62)).toBe(
      "$12,693.00 (150 SOL)"
    );
    // Less than half a cent and a thousandth of a SOL: something, and said so.
    expect(tradeAmountLabel({ lamports: "5000" }, 84.62)).toBe(
      "<$0.01 (<0.001 SOL)"
    );
  });

  test("without a rate, the SOL alone, as before", () => {
    expect(tradeAmountLabel({ lamports: "6000000" }, null)).toBe("0.006 SOL");
    for (const bad of [0, -200, NaN, Infinity])
      expect(tradeAmountLabel({ lamports: "6000000" }, bad)).toBe("0.006 SOL");
  });

  test("an amount that isn't a whole number of lamports in full counts as none", () => {
    for (const lamports of ["", "-5", "1.5", "1e9", "abc", " 5"])
      expect(tradeAmountLabel({ lamports }, 200)).toBe("$0.00 (0 SOL)");
  });

  test("put together, as a page shows its list", () => {
    const trades = [
      // This hour: no price yet, the rate for now.
      trade(ago(0) + 900),
      // The hour before: its own price.
      trade(ago(1) + 900),
      // Older, without its hour's price: SOL alone.
      trade(ago(30)),
      // Without a time.
      trade(null),
    ];
    expect(tradeHours(trades)).toEqual([ago(30), ago(1), ago(0)]);
    const rates = hourRates({ hours: [{ at: ago(1), usd: 150 }] });
    expect(
      trades.map((one) =>
        tradeAmountLabel(one.amount, tradeUsdRate(one.at, rates, LIVE, NOW))
      )
    ).toEqual([
      "$1.20 (0.006 SOL)",
      "$0.90 (0.006 SOL)",
      "0.006 SOL",
      "0.006 SOL",
    ]);
  });
});
