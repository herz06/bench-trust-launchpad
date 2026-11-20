/**
 * What a member is told when a trade didn't go through, in the words of the
 * token's AMM (trade-errors.ts). Every token is on DAMM v2, so the words
 * have to be the ones app/lib/trade/errors.ts has for DAMM v2's errors,
 * which errors.test.ts writes out. No network:
 *   bun test --conditions=react-server app/lib/amm/trade-errors.test.ts
 */
import { describe, expect, test } from "bun:test";
import type { Signature } from "@solana/kit";
import {
  DAMM_AMOUNT_IS_ZERO,
  DAMM_EXCEEDED_SLIPPAGE,
  DAMM_POOL_DISABLED,
  DAMM_PRICE_RANGE_VIOLATION,
  tradeErrorMessage,
} from "../trade/errors";
import { NOT_TRADED_HERE, TradeRefusedError } from "../trade/refusal";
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
/** DAMM v2's errors a trade can meet, the token programs' "not enough", one nobody knows, and none. */
const PROGRAM_ERRORS = [
  DAMM_EXCEEDED_SLIPPAGE,
  DAMM_POOL_DISABLED,
  DAMM_AMOUNT_IS_ZERO,
  DAMM_PRICE_RANGE_VIOLATION,
  1,
  4242,
  null,
];

describe("the words for a trade that didn't go through, on the token's AMM", () => {
  test("a token on DAMM v2: DAMM v2's words, for every way a trade can end and every error it can end with", () => {
    for (const failure of FAILURES)
      for (const programError of PROGRAM_ERRORS) {
        const error = new TradeSendError(failure, programError, SIGNATURE);
        expect(tradeErrorMessageOn(error, "damm")).toBe(
          tradeErrorMessage(error)
        );
      }
  });

  test("DAMM v2's numbers are read as DAMM v2's: its 6002 is the price that moved", () => {
    expect(
      tradeErrorMessageOn(
        new TradeSendError("refused", DAMM_EXCEEDED_SLIPPAGE),
        "damm"
      )
    ).toStartWith("The price moved more than your slippage allows");
    expect(
      tradeErrorMessageOn(
        new TradeSendError("refused", DAMM_PRICE_RANGE_VIOLATION),
        "damm"
      )
    ).toStartWith("The pool can't fill a trade of this size right now.");
  });

  test("a trade the page refused, and an error of another kind, read as they always have", () => {
    const refused = new TradeRefusedError(NOT_TRADED_HERE);
    expect(tradeErrorMessageOn(refused, "damm")).toBe(
      "This token can't be traded on Bench right now. Nothing was signed, and nothing was paid."
    );
    for (const other of [
      new Error("fetch failed: https://rpc.example.com/?api-key=secret"),
      "boom",
      null,
      undefined,
    ])
      expect(tradeErrorMessageOn(other, "damm")).toBe(
        "The trade couldn't be made. Nothing was sent."
      );
  });
});
