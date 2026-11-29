import { describe, expect, test } from "bun:test";
import type { Signature } from "@solana/kit";
import { TradeRefusedError } from "../trade/refusal";
import { TradeSendError, type TradeFailure } from "../trade/send";
import { WithdrawRefusedError } from "./client";
import { withdrawalErrorMessage } from "./errors";

const SIGNATURE =
  "62zh8oUZNUAEKTzC2goeSPmtmh6h9CvCZS6jjd47baKWsTGsejL4gh4BM26dQZa936xxcFYUwUunBZaaoWthmkVa" as Signature;
const FAILURES: TradeFailure[] = [
  "unchecked",
  "refused",
  "not_signed",
  "not_sent",
  "failed",
  "expired",
  "unknown",
];

describe("withdrawalErrorMessage", () => {
  test("a refusal of the page's: its own words, and that nothing was signed or paid", () => {
    expect(
      withdrawalErrorMessage(
        new WithdrawRefusedError({
          code: "no_amount",
          message: "Enter an amount.",
        })
      )
    ).toBe("Enter an amount. Nothing was signed, and nothing was paid.");
  });

  test("each way a withdrawal ends without being confirmed, in words about the withdrawal", () => {
    const said = (failure: TradeFailure, programError: number | null = null) =>
      withdrawalErrorMessage(
        new TradeSendError(failure, programError, SIGNATURE)
      );
    expect(said("unchecked")).toBe(
      "The network couldn't be reached to check this withdrawal, so it wasn't sent. Nothing was signed, and nothing was paid."
    );
    expect(said("refused")).toBe(
      "This withdrawal would fail, so it wasn't sent. Nothing was signed, and nothing was paid."
    );
    expect(said("not_signed")).toBe(
      "Your wallet didn't sign. If you signed in a while ago, sign in with X again. Nothing was sent."
    );
    expect(said("not_sent")).toBe(
      "The network didn't take the withdrawal. No SOL left your wallet."
    );
    expect(said("failed")).toBe(
      "The withdrawal was refused on the chain. Only the network fee was paid."
    );
    expect(said("expired")).toBe(
      "The withdrawal didn't land in time. No SOL left your wallet. Retry sends the same withdrawal again."
    );
    expect(said("unknown")).toBe(
      "The withdrawal was sent, but it couldn't be followed from here. Look at your balance before you try again: it may still land."
    );

    // The System Program's "not enough" says so, wherever it was met.
    const short =
      "Your wallet doesn't hold enough for this withdrawal any more.";
    expect(said("refused", 1)).toBe(
      `${short} Nothing was signed, and nothing was paid.`
    );
    expect(said("not_sent", 1)).toBe(`${short} No SOL left your wallet.`);
    expect(said("failed", 1)).toBe(`${short} Only the network fee was paid.`);
    // Another program's error number means nothing here.
    expect(said("refused", 6002)).toBe(said("refused"));

    // None of it speaks of a trade.
    for (const failure of FAILURES)
      for (const programError of [null, 1])
        expect(said(failure, programError)).not.toMatch(/trade/i);
  });

  test("anything else, a trade's refusal included: that nothing was sent", () => {
    for (const error of [
      new Error("fetch failed: rpc-secret"),
      new TradeRefusedError({ code: "no_amount", message: "Enter an amount." }),
      "a string",
      null,
    ])
      expect(withdrawalErrorMessage(error)).toBe(
        "The withdrawal couldn't be made. Nothing was sent."
      );
  });
});
