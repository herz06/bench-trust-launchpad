import { describe, expect, test } from "bun:test";
import type { Signature } from "@solana/kit";
import {
  DLMM_AMOUNT_IS_ZERO,
  DLMM_EXCEEDED_SLIPPAGE,
  DLMM_NOT_CONSUMING_FULL_AMOUNT_IN,
} from "../dlmm/program";
import {
  dlmmRefusalOf,
  tradeErrorMessage,
  tradeErrorMessageWith,
  tradeMayBeRetried,
} from "./errors";
import { NOT_TRADED_HERE, TradeRefusedError } from "./refusal";
import { TradeSendError } from "./send";

const SIGNATURE = "sig" as Signature;

/** What a member is told about a trade on a token whose pool is on DLMM Pro: its refusals read as DLMM Pro's. */
const onDlmmPro = (error: unknown) =>
  tradeErrorMessageWith(error, dlmmRefusalOf);

describe("what a member is told when a trade didn't go through", () => {
  test("the price moved more than the member's slippage: said so, that a retry or more slippage may get it through, and what it cost", () => {
    const moved =
      "The price moved more than your slippage allows before the trade could be made, so it wasn't made. Trying again, or allowing more slippage, may get it through.";
    // DLMM Pro's own error for it: ExceededSlippage, 6019.
    expect(DLMM_EXCEEDED_SLIPPAGE).toBe(6019);
    expect(onDlmmPro(new TradeSendError("refused", 6019))).toBe(
      `${moved} Nothing was signed, and nothing was paid.`
    );
    expect(onDlmmPro(new TradeSendError("not_sent", 6019))).toBe(
      `${moved} Nothing was traded.`
    );
    expect(onDlmmPro(new TradeSendError("failed", 6019, SIGNATURE))).toBe(
      `${moved} Only the network fee was paid.`
    );
    // A trade that ended that way may be tried again from the pop-up.
    expect(tradeMayBeRetried(new TradeSendError("refused", 6019))).toBe(true);
    // No slippage figure of its own: the member's may be any.
    expect(onDlmmPro(new TradeSendError("refused", 6019))).not.toMatch(
      /[0-9]%/
    );
  });

  test("DAMM v2's other refusals, and not enough in the wallet", () => {
    const told = (code: number) =>
      tradeErrorMessage(new TradeSendError("refused", code));
    expect(told(6015)).toStartWith(
      "The pool can't fill a trade of this size right now."
    );
    expect(told(6003)).toStartWith("Trading in this pool is switched off");
    expect(told(6006)).toStartWith("The amount is too small to trade.");
    expect(told(1)).toStartWith("Your wallet doesn't hold enough");
    // A refusal this page doesn't know is still a refusal.
    expect(told(4242)).toBe(
      "This trade would fail, so it wasn't sent. Nothing was signed, and nothing was paid."
    );
  });

  test("DLMM Pro's other refusals, and not enough in the wallet", () => {
    const told = (code: number) =>
      onDlmmPro(new TradeSendError("refused", code));
    // A trade DLMM Pro can't take whole: NotConsumingFullAmountIn, 6020.
    expect(DLMM_NOT_CONSUMING_FULL_AMOUNT_IN).toBe(6020);
    expect(told(6020)).toBe(
      "The pool can't fill a trade of this size right now. Try a smaller amount. Nothing was signed, and nothing was paid."
    );
    // Too small to trade: AmountIsZero, 6039.
    expect(DLMM_AMOUNT_IS_ZERO).toBe(6039);
    expect(told(6039)).toBe(
      "The amount is too small to trade. Nothing was signed, and nothing was paid."
    );
    // The token programs' "not enough".
    expect(told(1)).toBe(
      "Your wallet doesn't hold enough for this trade. Nothing was signed, and nothing was paid."
    );
    // A refusal this page doesn't know is still a refusal.
    expect(told(4242)).toBe(
      "This trade would fail, so it wasn't sent. Nothing was signed, and nothing was paid."
    );
  });

  test("a trade that couldn't be checked isn't said to fail", () => {
    const told = onDlmmPro(new TradeSendError("unchecked"));
    expect(told).toBe(
      "The network couldn't be reached to check this trade, so it wasn't sent. Nothing was signed, and nothing was paid."
    );
    expect(told).not.toContain("would fail");
    expect(tradeMayBeRetried(new TradeSendError("unchecked"))).toBe(true);
  });

  test("every way a trade can end says whether anything was paid", () => {
    expect(onDlmmPro(new TradeSendError("not_signed"))).toContain(
      "Nothing was sent."
    );
    expect(onDlmmPro(new TradeSendError("not_sent"))).toBe(
      "The network didn't take the trade. Nothing was traded."
    );
    expect(onDlmmPro(new TradeSendError("failed", null, SIGNATURE))).toBe(
      "The trade was refused on the chain. Only the network fee was paid."
    );
    expect(onDlmmPro(new TradeSendError("expired", null, SIGNATURE))).toContain(
      "Nothing was traded."
    );
    expect(onDlmmPro(new TradeSendError("unknown", null, SIGNATURE))).toContain(
      "it may still land"
    );
  });

  test("a trade the page refused says why, and that nothing was signed", () => {
    expect(
      tradeErrorMessage(
        new TradeRefusedError({
          code: "more_than_held",
          message: "You hold 12 tokens.",
        })
      )
    ).toBe("You hold 12 tokens. Nothing was signed, and nothing was paid.");
    expect(tradeErrorMessage(new TradeRefusedError(NOT_TRADED_HERE))).toBe(
      "This token can't be traded on Bench right now. Nothing was signed, and nothing was paid."
    );
  });

  test("a trade that may still land is not tried again; every other one may be", () => {
    expect(
      tradeMayBeRetried(new TradeSendError("unknown", null, SIGNATURE))
    ).toBe(false);
    for (const failure of [
      "refused",
      "not_signed",
      "not_sent",
      "failed",
      "expired",
    ] as const)
      expect(tradeMayBeRetried(new TradeSendError(failure))).toBe(true);
    expect(tradeMayBeRetried(new TradeRefusedError(NOT_TRADED_HERE))).toBe(
      true
    );
    expect(tradeMayBeRetried(new Error("fetch failed"))).toBe(true);
  });

  test("an error of another kind says nothing of itself", () => {
    for (const other of [
      new Error("fetch failed: https://rpc.example.com/?api-key=secret"),
      "boom",
      null,
      undefined,
    ]) {
      const told = tradeErrorMessage(other);
      expect(told).toBe("The trade couldn't be made. Nothing was sent.");
      expect(told).not.toContain("secret");
    }
  });
});
