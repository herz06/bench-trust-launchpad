/**
 * The trade box's refusals of a buy the pool can't fill (refusal.ts), for a
 * pool whose range has a top: a token on DLMM Pro (app/lib/amm/trade.ts:
 * maxBuyOn). Where the pool has no tokens left to sell, nobody can buy,
 * whatever is typed; above the largest buy it fills, the buy is refused
 * before anything is signed, in the words the page has for a program's
 * refusal of it. No network:
 *   bun test --conditions=react-server app/lib/trade/refusal.dlmm.test.ts
 */
import { describe, expect, test } from "bun:test";
import { CLEAR_STANDING } from "../chain/token-account";
import type { TradeQuote } from "./quote";
import { POOL_CANT_FILL, tradeRefusal, type TradeAttempt } from "./refusal";

const SOL = 1_000_000_000n;
const TOKEN = 1_000_000n;

const quote = (side: "buy" | "sell", amountIn: bigint): TradeQuote => ({
  side,
  amountIn,
  amountOut: 1n,
  feeLamports: 1n,
  feeNumerator: 15_000_000n,
  nextSqrtPrice: 1n,
});

/** A buy of 1 SOL by a member with 2 SOL, on a pool that fills buys up to 1.5 SOL. */
const buy = (more: Partial<TradeAttempt> = {}): TradeAttempt => ({
  side: "buy",
  ownToken: false,
  walletPlain: true,
  tokenAccount: CLEAR_STANDING,
  amountIn: SOL,
  quote: quote("buy", SOL),
  sellsForAtMost: null,
  maxSell: 5_000n * TOKEN,
  maxBuy: (3n * SOL) / 2n,
  holding: 0n,
  walletLamports: 2n * SOL,
  costs: { needed: 4_083_560n, returned: 2_039_280n },
  walletMinimum: 890_880n,
  words: {
    atLeast: (lamports) => `${lamports} lamports`,
    atMost: (lamports) => `${lamports} lamports`,
  },
  ...more,
});

const code = (attempt: TradeAttempt) => tradeRefusal(attempt)?.code ?? null;

const NOBODY_CAN_BUY =
  "Nobody can buy this token right now. The pool has no tokens left to sell: that changes with the next sale.";

describe("a buy the pool can't fill", () => {
  test("above the largest buy the pool fills: refused, in the words for a program's refusal of it", () => {
    const max = (3n * SOL) / 2n;
    expect(
      tradeRefusal(
        buy({ amountIn: max + 1n, quote: null, walletLamports: 3n * SOL })
      )
    ).toEqual({ code: "more_than_the_pool_fills", message: POOL_CANT_FILL });
    // Whatever the quote says: the line is the pool's.
    expect(
      code(
        buy({
          amountIn: max + 1n,
          quote: quote("buy", max + 1n),
          walletLamports: 3n * SOL,
        })
      )
    ).toBe("more_than_the_pool_fills");
    // At the largest buy and below it, nothing against it.
    expect(
      tradeRefusal(
        buy({
          amountIn: max,
          quote: quote("buy", max),
          walletLamports: 3n * SOL,
        })
      )
    ).toBeNull();
    expect(tradeRefusal(buy())).toBeNull();
  });

  test("not enough SOL is said first, then the pool's line, then an amount without a quote is too small", () => {
    const over = (3n * SOL) / 2n + 1n;
    // The wallet can't pay for it either: that is what is said.
    expect(
      code(buy({ amountIn: over, quote: null, walletLamports: SOL }))
    ).toBe("not_enough_sol");
    // It can: the pool's line, not "too small", though there is no quote.
    expect(
      code(buy({ amountIn: over, quote: null, walletLamports: 3n * SOL }))
    ).toBe("more_than_the_pool_fills");
    // Within the line, an amount without a quote is too small, as ever.
    expect(code(buy({ quote: null }))).toBe("too_small");
  });

  test("where the pool has no tokens left to sell, nobody can buy: said whatever is typed, and also with nothing typed", () => {
    for (const amountIn of [null, 0n, 1n, SOL, 10n ** 18n])
      expect(
        tradeRefusal(
          buy({ maxBuy: 0n, amountIn, quote: null, walletLamports: 0n })
        )
      ).toEqual({ code: "nobody_can_buy", message: NOBODY_CAN_BUY });
    // The owner is told first, as always.
    expect(code(buy({ maxBuy: 0n, ownToken: true }))).toBe("own_token");
  });

  test("a sale knows nothing of the line: a pool nobody can buy into is sold into as before", () => {
    const sale: Partial<TradeAttempt> = {
      side: "sell",
      amountIn: 100n * TOKEN,
      quote: quote("sell", 100n * TOKEN),
      holding: 1_000n * TOKEN,
      costs: { needed: 2_044_280n, returned: 2_039_280n },
    };
    expect(tradeRefusal(buy({ ...sale, maxBuy: 0n }))).toBeNull();
    expect(
      tradeRefusal(buy({ ...sale, maxBuy: 0n, amountIn: 10n ** 18n }))
    ).not.toBeNull();
    expect(code(buy({ ...sale, maxBuy: 0n, amountIn: 10n ** 18n }))).toBe(
      "more_than_held"
    );
  });

  test("a pool without a line (none, or not said) refuses no buy for its size", () => {
    for (const maxBuy of [null, undefined])
      for (const amountIn of [SOL, 10n ** 15n]) {
        const attempt = buy({
          maxBuy,
          amountIn,
          quote: quote("buy", amountIn),
          walletLamports: 10n ** 16n,
        });
        expect(tradeRefusal(attempt)).toBeNull();
      }
  });
});
