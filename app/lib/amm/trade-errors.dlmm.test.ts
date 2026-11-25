/**
 * What a member is told when a trade on a token whose pool is on DLMM Pro
 * didn't go through (trade-errors.ts, app/lib/trade/errors.ts:
 * dlmmRefusalOf): DLMM Pro's own numbers read as DLMM Pro's, into the same
 * sentences the page has for DAMM v2; and no sentence the page can say, on
 * any of DLMM Pro's errors or any of the page's own refusals, names an AMM
 * or what one is made of. No network:
 *   bun test --conditions=react-server app/lib/amm/trade-errors.dlmm.test.ts
 */
import { describe, expect, test } from "bun:test";
import type { Signature } from "@solana/kit";
import {
  DLMM_AMOUNT_IS_ZERO,
  DLMM_EXCEEDED_SLIPPAGE,
  DLMM_INVALID_ACTIVATION_ACCESS,
  DLMM_LIQUIDITY_IS_ZERO,
  DLMM_NOT_CONSUMING_FULL_AMOUNT_IN,
  DLMM_PRO_ERRORS,
} from "../dlmm/program";
import {
  DAMM_AMOUNT_IS_ZERO,
  DAMM_EXCEEDED_SLIPPAGE,
  DAMM_POOL_DISABLED,
  DAMM_PRICE_RANGE_VIOLATION,
  dammRefusalOf,
  dlmmRefusalOf,
  tradeErrorMessage,
  tradeErrorMessageWith,
} from "../trade/errors";
import {
  NOT_AN_AMOUNT,
  NOT_TRADED_HERE,
  notAnAmount,
  POOL_CANT_FILL,
  TradeRefusedError,
  tradeRefusal,
  type TradeAttempt,
  type TradeRefusal,
  type TradeRefusalCode,
} from "../trade/refusal";
import { TradeSendError, type TradeFailure } from "../trade/send";
import { tradeErrorMessageOn } from "./trade-errors";

const SIGNATURE = "sig" as Signature;
const FAILURES: readonly TradeFailure[] = [
  "unchecked",
  "refused",
  "not_signed",
  "not_sent",
  "failed",
  "expired",
  "unknown",
];

/** Words a member must never read: an AMM's name, or what one is made of. */
const AMM_WORDS = /dlmm|damm|meteora|amm|tick|bin|liquidity/i;

describe("DLMM Pro's refusals, in the page's words", () => {
  test("the price moved, the pool can't fill it, too small, not enough in the wallet: today's sentences", () => {
    expect(dlmmRefusalOf(DLMM_EXCEEDED_SLIPPAGE)).toBe(
      dammRefusalOf(DAMM_EXCEEDED_SLIPPAGE)
    );
    expect(dlmmRefusalOf(DLMM_EXCEEDED_SLIPPAGE)).toStartWith(
      "The price moved more than your slippage allows"
    );
    expect(dlmmRefusalOf(DLMM_NOT_CONSUMING_FULL_AMOUNT_IN)).toBe(
      POOL_CANT_FILL
    );
    expect(dammRefusalOf(DAMM_PRICE_RANGE_VIOLATION)).toBe(POOL_CANT_FILL);
    expect(POOL_CANT_FILL).toBe(
      "The pool can't fill a trade of this size right now. Try a smaller amount."
    );
    expect(dlmmRefusalOf(DLMM_AMOUNT_IS_ZERO)).toBe(
      dammRefusalOf(DAMM_AMOUNT_IS_ZERO)
    );
    expect(dlmmRefusalOf(1)).toBe(dammRefusalOf(1));
    expect(dlmmRefusalOf(1)).toStartWith("Your wallet doesn't hold enough");
  });

  test("every other error of DLMM Pro's gets the general sentence: none is the member's to put right", () => {
    const worded = [
      DLMM_EXCEEDED_SLIPPAGE,
      DLMM_NOT_CONSUMING_FULL_AMOUNT_IN,
      DLMM_AMOUNT_IS_ZERO,
    ];
    expect(DLMM_PRO_ERRORS).toHaveLength(51);
    for (const { code } of DLMM_PRO_ERRORS)
      if (!worded.includes(code)) expect(dlmmRefusalOf(code)).toBeNull();
    // Nothing on the trade's way, swaps not open: the general sentence.
    expect(dlmmRefusalOf(DLMM_LIQUIDITY_IS_ZERO)).toBeNull();
    expect(dlmmRefusalOf(DLMM_INVALID_ACTIVATION_ACCESS)).toBeNull();
    expect(
      tradeErrorMessageOn(
        new TradeSendError("refused", DLMM_LIQUIDITY_IS_ZERO),
        "dlmm"
      )
    ).toBe(
      "This trade would fail, so it wasn't sent. Nothing was signed, and nothing was paid."
    );
    expect(dlmmRefusalOf(4242)).toBeNull();
    expect(dlmmRefusalOf(null)).toBeNull();
  });

  test("a number is read by the AMM that refused: DAMM v2's 6002 and 6015 mean nothing of the kind on DLMM Pro, and the other way round", () => {
    // DLMM Pro's 6002 is "Invalid admin", its 6015 "Invalid tick array".
    for (const code of [
      DAMM_EXCEEDED_SLIPPAGE,
      DAMM_PRICE_RANGE_VIOLATION,
      DAMM_POOL_DISABLED,
      DAMM_AMOUNT_IS_ZERO,
    ])
      expect(dlmmRefusalOf(code)).toBeNull();
    // DAMM v2 has no 6019, 6020 or 6039 of the kind.
    for (const code of [
      DLMM_EXCEEDED_SLIPPAGE,
      DLMM_NOT_CONSUMING_FULL_AMOUNT_IN,
      DLMM_AMOUNT_IS_ZERO,
    ])
      expect(dammRefusalOf(code)).toBeNull();
    const moved = new TradeSendError("refused", DLMM_EXCEEDED_SLIPPAGE);
    expect(tradeErrorMessageOn(moved, "dlmm")).toStartWith(
      "The price moved more than your slippage allows"
    );
    expect(tradeErrorMessageOn(moved, "damm")).toBe(
      "This trade would fail, so it wasn't sent. Nothing was signed, and nothing was paid."
    );
  });

  test("on DLMM Pro the page says what it says on DAMM v2 for every way a trade can end, with DLMM Pro's refusal in it", () => {
    for (const failure of FAILURES)
      for (const programError of [
        ...DLMM_PRO_ERRORS.map(({ code }) => code),
        1,
        4242,
        null,
      ]) {
        const error = new TradeSendError(failure, programError, SIGNATURE);
        expect(tradeErrorMessageOn(error, "dlmm")).toBe(
          tradeErrorMessageWith(error, dlmmRefusalOf)
        );
      }
    // DAMM v2's words are what they always were.
    for (const failure of FAILURES)
      for (const programError of [6002, 6003, 6006, 6015, 6019, 1, null]) {
        const error = new TradeSendError(failure, programError, SIGNATURE);
        expect(tradeErrorMessageWith(error, dammRefusalOf)).toBe(
          tradeErrorMessage(error)
        );
      }
  });

  test("the price moved, the pool can't fill it, too small, not enough in the wallet: each in its own sentence", () => {
    expect(dlmmRefusalOf(DLMM_EXCEEDED_SLIPPAGE)).toBe(
      "The price moved more than your slippage allows before the trade could be made, so it wasn't made. Trying again, or allowing more slippage, may get it through."
    );
    expect(dlmmRefusalOf(DLMM_NOT_CONSUMING_FULL_AMOUNT_IN)).toBe(
      POOL_CANT_FILL
    );
    expect(POOL_CANT_FILL).toBe(
      "The pool can't fill a trade of this size right now. Try a smaller amount."
    );
    expect(dlmmRefusalOf(DLMM_AMOUNT_IS_ZERO)).toBe(
      "The amount is too small to trade."
    );
    expect(dlmmRefusalOf(1)).toBe(
      "Your wallet doesn't hold enough for this trade."
    );
  });

  test("DLMM Pro's numbers are read as DLMM Pro's: its 6019 is the price that moved, its 6020 a trade the pool can't fill", () => {
    expect(
      tradeErrorMessageOn(
        new TradeSendError("refused", DLMM_EXCEEDED_SLIPPAGE),
        "dlmm"
      )
    ).toStartWith("The price moved more than your slippage allows");
    expect(
      tradeErrorMessageOn(
        new TradeSendError("refused", DLMM_NOT_CONSUMING_FULL_AMOUNT_IN),
        "dlmm"
      )
    ).toStartWith("The pool can't fill a trade of this size right now.");
    // DLMM Pro's own 6002, 6003, 6006 and 6015 are no refusal a member can
    // put right: the general sentence.
    for (const [code, name] of [
      [6002, "InvalidAdmin"],
      [6003, "InvalidPermission"],
      [6006, "UnsupportedMint"],
      [6015, "InvalidTickArray"],
    ] as const) {
      expect(DLMM_PRO_ERRORS.find((error) => error.code === code)?.name).toBe(
        name
      );
      expect(dlmmRefusalOf(code)).toBeNull();
      expect(
        tradeErrorMessageOn(new TradeSendError("refused", code), "dlmm")
      ).toBe(
        "This trade would fail, so it wasn't sent. Nothing was signed, and nothing was paid."
      );
    }
  });

  test("a token on DLMM Pro: DLMM Pro's words, for every way a trade can end and every error it can end with", () => {
    for (const failure of FAILURES)
      for (const programError of [
        ...DLMM_PRO_ERRORS.map(({ code }) => code),
        1,
        4242,
        null,
      ]) {
        const error = new TradeSendError(failure, programError, SIGNATURE);
        expect(tradeErrorMessageOn(error, "dlmm")).toBe(
          tradeErrorMessageWith(error, dlmmRefusalOf)
        );
      }
  });

  test("a trade the page refused, and an error of another kind, read as they always have on DLMM Pro", () => {
    const refused = new TradeRefusedError(NOT_TRADED_HERE);
    expect(tradeErrorMessageOn(refused, "dlmm")).toBe(
      "This token can't be traded on Bench right now. Nothing was signed, and nothing was paid."
    );
    for (const other of [
      new Error("fetch failed: https://rpc.example.com/?api-key=secret"),
      "boom",
      null,
      undefined,
    ])
      expect(tradeErrorMessageOn(other, "dlmm")).toBe(
        "The trade couldn't be made. Nothing was sent."
      );
  });
});

/** An attempt that the page refuses with each of its reasons: every one there is. */
function everyRefusal(): Record<TradeRefusalCode, TradeRefusal[]> {
  const words = {
    atLeast: (lamports: bigint) => `${lamports} lamports`,
    atMost: (lamports: bigint) => `${lamports} lamports`,
  };
  const quote = {
    side: "buy" as const,
    amountIn: 1n,
    amountOut: 1n,
    feeLamports: 1n,
    feeNumerator: 15_000_000n,
    nextSqrtPrice: 1n,
  };
  const base: TradeAttempt = {
    side: "buy",
    ownToken: false,
    amountIn: 1_000n,
    quote,
    sellsForAtMost: null,
    maxSell: 1_000n,
    maxBuy: 10_000n,
    holding: 500n,
    walletLamports: 10n ** 12n,
    costs: { needed: 5_000n, returned: 0n },
    walletMinimum: 890_880n,
    words,
  };
  const sell = { ...base, side: "sell" as const };
  const attempts: TradeAttempt[] = [
    { ...base, ownToken: true },
    { ...sell, holding: 0n },
    { ...sell, maxSell: 0n },
    { ...sell, sellsForAtMost: 0n },
    { ...sell, sellsForAtMost: 7n },
    { ...base, maxBuy: 0n },
    { ...base, amountIn: null, quote: null },
    { ...sell, amountIn: 600n },
    { ...sell, holding: 5_000n, amountIn: 2_000n },
    { ...base, walletLamports: 900n },
    { ...sell, walletLamports: 900n },
    {
      ...base,
      walletLamports: 1_000n,
      costs: { needed: 5_000n, returned: 2_039_280n },
    },
    { ...base, amountIn: 10_001n, quote: null },
    { ...base, quote: null },
  ];
  const found = {} as Record<TradeRefusalCode, TradeRefusal[]>;
  const add = (refusal: TradeRefusal | null) => {
    if (!refusal) throw new Error("an attempt that isn't refused");
    (found[refusal.code] ??= []).push(refusal);
  };
  for (const attempt of attempts) add(tradeRefusal(attempt));
  add(NOT_TRADED_HERE);
  add(NOT_AN_AMOUNT);
  add(notAnAmount("1,5", "usd"));
  add(notAnAmount("1,5", "sol"));
  return found;
}

describe("nothing a member reads names an AMM", () => {
  test("every refusal of the page's own, the two new ones among them", () => {
    const refusals = everyRefusal();
    // Every reason there is: a reason added later fails to compile here
    // until it is named, and then until an attempt above gets it.
    const codes: Record<TradeRefusalCode, true> = {
      own_token: true,
      not_traded_here: true,
      not_an_amount: true,
      no_amount: true,
      nothing_held: true,
      nobody_can_sell: true,
      nobody_can_buy: true,
      more_than_it_brings: true,
      more_than_held: true,
      more_than_the_pool_pays: true,
      more_than_the_pool_fills: true,
      too_small: true,
      not_enough_sol: true,
    };
    expect(Object.keys(refusals).sort()).toEqual(Object.keys(codes).sort());
    expect(refusals.nobody_can_buy[0].message).toBe(
      "Nobody can buy this token right now. The pool has no tokens left to sell: that changes with the next sale."
    );
    expect(refusals.more_than_the_pool_fills[0].message).toBe(POOL_CANT_FILL);
    for (const list of Object.values(refusals))
      for (const refusal of list) {
        expect(refusal.message).not.toMatch(AMM_WORDS);
        expect(
          tradeErrorMessageOn(new TradeRefusedError(refusal), "dlmm")
        ).not.toMatch(AMM_WORDS);
      }
  });

  test("every error of DLMM Pro's, 6000 to 6050, through every way a trade can end", () => {
    const codes = DLMM_PRO_ERRORS.map(({ code }) => code);
    expect(codes[0]).toBe(6000);
    expect(codes.at(-1)).toBe(6050);
    let said = 0;
    for (const failure of FAILURES)
      for (const programError of [...codes, 1, null])
        for (const signature of [undefined, SIGNATURE]) {
          const told = tradeErrorMessageOn(
            new TradeSendError(failure, programError, signature),
            "dlmm"
          );
          expect(told).not.toMatch(AMM_WORDS);
          said += 1;
        }
    expect(said).toBe(FAILURES.length * (codes.length + 2) * 2);
    // And what is said of an error of any other kind.
    for (const other of [
      new Error("dlmm pool account 6020 InvalidTickArray"),
      "Meteora",
      null,
    ])
      expect(tradeErrorMessageOn(other, "dlmm")).not.toMatch(AMM_WORDS);
  });
});
