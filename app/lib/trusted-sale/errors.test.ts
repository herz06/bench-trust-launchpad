import { describe, expect, test } from "bun:test";
import { TrustedSaleRequestError, type TrustedSaleStage } from "./client";
import {
  runSaleAction,
  SaleActionError,
  saleErrorMessage,
  saleFailureOf,
  saleMayBeRetried,
  type SaleAction,
} from "./errors";

/** Bench's answer with a code, as client.ts throws it. */
const answered = (code: string, status = 400) =>
  new TrustedSaleRequestError(code, "the server's own words", status);
/** What `fetch` throws when Bench can't be reached. */
const unreached = () => new TypeError("Failed to fetch");

const failed = (
  action: SaleAction,
  stage: TrustedSaleStage | null,
  cause: unknown
) => new SaleActionError(action, stage, cause);

describe("running an action", () => {
  test("passes each stage on as it begins, and resolves when the action does", async () => {
    const seen: TrustedSaleStage[] = [];
    await runSaleAction(
      "deposit",
      async (onStage) => {
        onStage("preparing");
        onStage("signing");
        onStage("confirming");
        return { signature: "sig" };
      },
      (stage) => seen.push(stage)
    );
    expect(seen).toEqual(["preparing", "signing", "confirming"]);
  });

  test("a failure says which action it was and the stage it had reached", async () => {
    const cause = unreached();
    const error = await runSaleAction("withdraw", async (onStage) => {
      onStage("preparing");
      onStage("signing");
      throw cause;
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SaleActionError);
    expect(error).toMatchObject({ action: "withdraw", stage: "signing" });
    expect((error as SaleActionError).cause).toBe(cause);
  });

  test("a failure before any stage began has none", async () => {
    const error = await runSaleAction("deposit", async () => {
      throw answered("bad_request", 0);
    }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ action: "deposit", stage: null });
  });
});

describe("how a failed action ended", () => {
  test("while preparing: Bench's refusal by its code, or Bench couldn't be asked", () => {
    expect(
      saleFailureOf(failed("deposit", "preparing", answered("not_connected")))
    ).toEqual({ kind: "refused", code: "not_connected" });
    // The route's own word for anything that went wrong in it.
    expect(
      saleFailureOf(failed("deposit", "preparing", answered("send_failed")))
    ).toEqual({ kind: "refused", code: "send_failed" });
    expect(saleFailureOf(failed("deposit", "preparing", unreached()))).toEqual({
      kind: "unreachable",
    });
    expect(saleFailureOf(failed("deposit", null, unreached()))).toEqual({
      kind: "unreachable",
    });
  });

  test("while signing: the wallet didn't sign, or what Bench prepared couldn't be read", () => {
    expect(
      saleFailureOf(failed("deposit", "signing", new Error("session expired")))
    ).toEqual({ kind: "not_signed" });
    expect(
      saleFailureOf(
        failed("deposit", "signing", answered("bad_transaction", 0))
      )
    ).toEqual({ kind: "unreadable" });
  });

  test("at the relay: a transaction that landed and was refused moved nothing, and is a refusal too", () => {
    expect(
      saleFailureOf(
        failed("deposit", "confirming", answered("failed_on_chain", 422))
      )
    ).toEqual({ kind: "refused", code: "failed_on_chain" });
    expect(
      saleFailureOf(
        failed("deposit", "confirming", answered("simulation_unavailable", 503))
      )
    ).toEqual({ kind: "refused", code: "simulation_unavailable" });
  });

  test("while preparing: a transaction that isn't the action asked for is refused by this page", () => {
    expect(
      saleFailureOf(
        failed("deposit", "preparing", answered("wrong_transaction", 0))
      )
    ).toEqual({ kind: "refused", code: "wrong_transaction" });
  });

  test("at the relay: a refusal before sending is one, by its code", () => {
    for (const code of [
      "forbidden",
      "unavailable",
      "bad_request",
      "signed_out",
      "not_onboarded",
      "no_wallet",
      "rate_limited",
      "terms_not_accepted",
      "not_a_bench_token",
      "sale_not_open",
      "owner_unknown",
      "own_token",
      "not_connected",
      "not_own_wallet",
      "below_minimum",
      "level_below_minimum",
      "bad_transaction",
      "no_ticket",
      "simulation_failed",
      "relay_pending",
      "approval_used",
      "wallet_not_plain",
      "token_account_handed_away",
    ])
      expect(
        saleFailureOf(failed("deposit", "confirming", answered(code)))
      ).toEqual({ kind: "refused", code });
  });

  test("a deposit whose token account another wallet holds now: said plainly, refused before sending, and never offered again", () => {
    for (const stage of ["preparing", "confirming"] as const) {
      const error = failed(
        "deposit",
        stage,
        answered("token_account_handed_away", 409)
      );
      expect(saleFailureOf(error)).toEqual({
        kind: "refused",
        code: "token_account_handed_away",
      });
      expect(saleErrorMessage("deposit", error)).toBe(
        "Your account of this token is held by another wallet now, so a deposit can't open it. Only that wallet can hand it back or close it. Nothing was deposited."
      );
      expect(saleMayBeRetried("deposit", error)).toBe(false);
    }
  });

  test("a deposit past Bench's payer budget for the day (N-07): said plainly, refused before sending, not offered again today", () => {
    const error = failed("deposit", "confirming", answered("over_budget", 503));
    expect(saleFailureOf(error)).toEqual({
      kind: "refused",
      code: "over_budget",
    });
    expect(saleErrorMessage("deposit", error)).toBe(
      "Bench has paid for as many deposits as it can today. Try again tomorrow; you can still take a deposit back. Nothing was deposited."
    );
    expect(saleMayBeRetried("deposit", error)).toBe(false);
  });

  test("while preparing a deposit: the wallet not signing the order's secret is the wallet not signing; a level is said in its own words", () => {
    expect(
      saleFailureOf(failed("deposit", "preparing", answered("not_signed", 0)))
    ).toEqual({ kind: "not_signed" });
    expect(
      saleErrorMessage(
        "deposit",
        failed("deposit", "preparing", answered("level_below_minimum", 400))
      )
    ).toBe("A trust level is at least 0.001 SOL. Nothing was deposited.");
    expect(
      saleErrorMessage(
        "deposit",
        failed("deposit", "preparing", answered("level_unconfirmed", 0))
      )
    ).toBe(
      "Your trust level couldn't be confirmed. Set it again with Change level. Nothing was deposited."
    );
  });

  test("at the relay: anything else leaves open whether it was sent", () => {
    for (const cause of [
      // A send that failed, a confirmation that didn't come in time.
      answered("send_failed", 502),
      answered("not_confirmed", 504),
      // An answer that can't be read: a gateway's page, say.
      answered("request_failed", 504),
      // No answer at all.
      unreached(),
      // A code this page doesn't know.
      answered("something_new", 500),
      "not even an error",
    ])
      expect(saleFailureOf(failed("deposit", "confirming", cause))).toEqual({
        kind: "maybe_sent",
      });
  });

  test("an error that didn't come through runSaleAction counts as before any stage", () => {
    expect(saleFailureOf(answered("rate_limited", 429))).toEqual({
      kind: "refused",
      code: "rate_limited",
    });
    expect(saleFailureOf(new Error("anything"))).toEqual({
      kind: "unreachable",
    });
  });
});

describe("what the member is told", () => {
  test("never the error's own text", () => {
    const stages: (TrustedSaleStage | null)[] = [
      null,
      "preparing",
      "signing",
      "confirming",
    ];
    const causes = [
      answered("not_connected"),
      answered("send_failed", 502),
      answered("simulation_failed", 422),
      answered("something_new", 500),
      new Error("the server's own words"),
    ];
    for (const action of ["deposit", "withdraw"] as const)
      for (const stage of stages)
        for (const cause of causes)
          expect(
            saleErrorMessage(action, failed(action, stage, cause))
          ).not.toContain("the server's own words");
  });

  test("a refusal says why, and that nothing moved", () => {
    expect(
      saleErrorMessage(
        "deposit",
        failed("deposit", "preparing", answered("not_connected", 403))
      )
    ).toBe(
      "Only the owner's connections can deposit into this trusted sale. Nothing was deposited."
    );
    expect(
      saleErrorMessage(
        "withdraw",
        failed("withdraw", "preparing", answered("no_ticket", 404))
      )
    ).toBe("You have no deposit in this trusted sale. Nothing was taken back.");
    // The same refusal at the relay: it checks everything again.
    expect(
      saleErrorMessage(
        "deposit",
        failed("deposit", "confirming", answered("below_minimum"))
      )
    ).toBe("A deposit is at least 0.001 SOL. Nothing was deposited.");
  });

  test("a closed sale is said for the action it stopped", () => {
    expect(
      saleErrorMessage(
        "deposit",
        failed("deposit", "preparing", answered("sale_not_open", 409))
      )
    ).toBe(
      "The owner has closed this trusted sale, and the token is launching: nothing can be deposited now. Nothing was deposited."
    );
    expect(
      saleErrorMessage(
        "withdraw",
        failed("withdraw", "preparing", answered("sale_not_open", 409))
      )
    ).toBe(
      "The owner has closed this trusted sale, and the token is launching: deposits can't be taken back now. Nothing was taken back."
    );
  });

  test("another deposit or take-back still on its way, and an approval used already: nothing was sent", () => {
    expect(
      saleErrorMessage(
        "withdraw",
        failed("withdraw", "confirming", answered("relay_pending", 409))
      )
    ).toBe(
      "Another deposit or take-back of yours is on its way. Look at your position on this page once it has landed. Nothing was taken back."
    );
    expect(
      saleErrorMessage(
        "deposit",
        failed("deposit", "confirming", answered("approval_used", 409))
      )
    ).toBe(
      "Bench's approval of this deposit was used already. Try again: the deposit is prepared with a new one. Nothing was deposited."
    );
  });

  test("a take-back into a wallet that isn't a plain wallet any more: where the deposit stays, and that it can't go to another wallet for now; refused before sending, and never offered again", () => {
    for (const stage of ["preparing", "confirming"] as const) {
      const error = failed(
        "withdraw",
        stage,
        answered("wallet_not_plain", 409)
      );
      expect(saleFailureOf(error)).toEqual({
        kind: "refused",
        code: "wallet_not_plain",
      });
      expect(saleErrorMessage("withdraw", error)).toBe(
        "Your wallet can't receive SOL from Bench any more: it was changed into another kind of account. Your deposit stays in the sale, and Bench has no way yet to pay it to another wallet. Nothing was taken back."
      );
      expect(saleMayBeRetried("withdraw", error)).toBe(false);
    }
  });

  test("a transaction the network would refuse wasn't sent", () => {
    expect(
      saleErrorMessage(
        "deposit",
        failed("deposit", "confirming", answered("simulation_failed", 422))
      )
    ).toBe(
      "The network would refuse this deposit, so it wasn't sent. Nothing was deposited."
    );
    expect(
      saleErrorMessage(
        "withdraw",
        failed("withdraw", "confirming", answered("simulation_failed", 422))
      )
    ).toBe(
      "The network would refuse this take-back, so it wasn't sent. Nothing was taken back."
    );
  });

  test("Bench out of reach, a wallet that didn't sign, and something unreadable", () => {
    expect(
      saleErrorMessage("deposit", failed("deposit", "preparing", unreached()))
    ).toBe("Bench couldn't be reached. Nothing was deposited.");
    expect(
      saleErrorMessage(
        "withdraw",
        failed("withdraw", "signing", new Error("no session"))
      )
    ).toBe(
      "Your wallet didn't sign. If you signed in a while ago, sign in with X again. Nothing was taken back."
    );
    expect(
      saleErrorMessage(
        "deposit",
        failed("deposit", "signing", answered("bad_transaction", 0))
      )
    ).toBe(
      "What Bench prepared couldn't be read here, so it wasn't signed. Nothing was deposited."
    );
    expect(
      saleErrorMessage(
        "deposit",
        failed("deposit", "preparing", answered("request_failed", 500))
      )
    ).toBe("Bench's answer couldn't be read. Nothing was deposited.");
  });

  test("the new answers in words: nothing moved, and what Bench prepared that wasn't asked for", () => {
    expect(
      saleErrorMessage(
        "deposit",
        failed("deposit", "confirming", answered("failed_on_chain", 422))
      )
    ).toBe("The network refused this deposit. Nothing was deposited.");
    expect(
      saleErrorMessage(
        "withdraw",
        failed(
          "withdraw",
          "confirming",
          answered("simulation_unavailable", 503)
        )
      )
    ).toBe(
      "The network couldn't be asked to check this take-back, so it wasn't sent. Nothing was taken back."
    );
    expect(
      saleErrorMessage(
        "deposit",
        failed("deposit", "preparing", answered("wrong_transaction", 0))
      )
    ).toBe(
      "What Bench prepared isn't this deposit, so it wasn't signed. Nothing was deposited."
    );
    // A request whose time ran out at the relay may still land.
    const timedOut = Object.assign(new Error("timed out"), {
      name: "TimeoutError",
    });
    expect(saleFailureOf(failed("deposit", "confirming", timedOut))).toEqual({
      kind: "maybe_sent",
    });
  });

  test("a code this page doesn't know is named by the action, not guessed at", () => {
    expect(
      saleErrorMessage(
        "deposit",
        failed("deposit", "preparing", answered("something_new", 500))
      )
    ).toBe("Bench couldn't prepare this deposit. Nothing was deposited.");
    expect(
      saleErrorMessage(
        "withdraw",
        failed("withdraw", "preparing", answered("send_failed", 502))
      )
    ).toBe("Bench couldn't prepare this take-back. Nothing was taken back.");
  });

  test("an action that may have been sent is never said to have failed", () => {
    const deposit = saleErrorMessage(
      "deposit",
      failed("deposit", "confirming", answered("send_failed", 502))
    );
    expect(deposit).toBe(
      "The deposit was handed to Bench, but its confirmation didn't come back. It may still land: look at your position on this page before you deposit again."
    );
    expect(deposit).not.toContain("Nothing was deposited");
    const takeBack = saleErrorMessage(
      "withdraw",
      failed("withdraw", "confirming", unreached())
    );
    expect(takeBack).toBe(
      "The take-back was handed to Bench, but its confirmation didn't come back. It may still land: look at your position on this page before you take it back again."
    );
    expect(takeBack).not.toContain("Nothing was taken back");
  });
});

describe("whether the pop-up offers to try again", () => {
  test("never a deposit that may have been sent: it could deposit twice", () => {
    for (const cause of [answered("send_failed", 502), unreached()])
      expect(
        saleMayBeRetried("deposit", failed("deposit", "confirming", cause))
      ).toBe(false);
  });

  test("never a take-back that may have been sent either: the page reads the position again instead", () => {
    for (const cause of [
      answered("send_failed", 502),
      answered("not_confirmed", 504),
      unreached(),
    ])
      expect(
        saleMayBeRetried("withdraw", failed("withdraw", "confirming", cause))
      ).toBe(false);
  });

  test("the new answers: a check the network couldn't make may be tried again; one it refused, or a transaction that isn't the action, not", () => {
    const may = (code: string, stage: TrustedSaleStage) =>
      saleMayBeRetried("deposit", failed("deposit", stage, answered(code)));
    expect(may("simulation_unavailable", "confirming")).toBe(true);
    expect(may("failed_on_chain", "confirming")).toBe(false);
    expect(may("wrong_transaction", "preparing")).toBe(false);
  });

  test("Bench's approval key unavailable (the second review's H-26): deposits only, said so, and may be tried again", () => {
    const failure = failed(
      "deposit",
      "preparing",
      answered("approval_unavailable", 503)
    );
    expect(saleErrorMessage("deposit", failure)).toBe(
      "Deposits aren't available right now. You can still take a deposit back. Nothing was deposited."
    );
    expect(saleMayBeRetried("deposit", failure)).toBe(true);
    // At the relay: refused before anything was sent.
    expect(
      saleFailureOf(
        failed("deposit", "confirming", answered("approval_unavailable", 503))
      )
    ).toEqual({ kind: "refused", code: "approval_unavailable" });
  });

  test("Bench's settings unread from the chain (the second review's H-38): said as such, before anything was signed, and may be tried again", () => {
    const failure = failed(
      "withdraw",
      "preparing",
      answered("settings_unread", 0)
    );
    expect(saleFailureOf(failure)).toEqual({
      kind: "refused",
      code: "settings_unread",
    });
    expect(saleErrorMessage("withdraw", failure)).toBe(
      "Bench's settings can't be read from the chain right now, so this take-back can't be checked before you sign it. Nothing was taken back."
    );
    expect(saleMayBeRetried("withdraw", failure)).toBe(true);
  });

  test("the sale unread from the chain (the second review's H-24: an order's secret is made for the sale's round): said as such, before anything was signed, and may be tried again", () => {
    const failure = failed("deposit", "preparing", answered("sale_unread", 0));
    expect(saleFailureOf(failure)).toEqual({
      kind: "refused",
      code: "sale_unread",
    });
    expect(saleErrorMessage("deposit", failure)).toBe(
      "This sale can't be read from the chain right now, so your order can't be sealed yet. Nothing was deposited."
    );
    expect(saleMayBeRetried("deposit", failure)).toBe(true);
  });

  test("an approval used already may be tried again, with a new one; not while another action of the member's is on its way", () => {
    const may = (code: string) =>
      saleMayBeRetried(
        "deposit",
        failed("deposit", "confirming", answered(code, 409))
      );
    expect(may("approval_used")).toBe(true);
    expect(may("relay_pending")).toBe(false);
  });

  test("after a refusal only where another try can get past it", () => {
    const may = (code: string, stage: TrustedSaleStage = "preparing") =>
      saleMayBeRetried("deposit", failed("deposit", stage, answered(code)));
    for (const code of ["unavailable", "send_failed", "request_failed"])
      expect(may(code)).toBe(true);
    expect(may("simulation_failed", "confirming")).toBe(true);
    for (const code of [
      "not_connected",
      "own_token",
      "sale_not_open",
      "below_minimum",
      "signed_out",
      "rate_limited",
      "no_ticket",
      "something_new",
    ])
      expect(may(code)).toBe(false);
    expect(may("not_connected", "confirming")).toBe(false);
  });

  test("when Bench couldn't be reached, and when the wallet didn't sign", () => {
    expect(
      saleMayBeRetried("deposit", failed("deposit", "preparing", unreached()))
    ).toBe(true);
    expect(
      saleMayBeRetried(
        "deposit",
        failed("deposit", "signing", new Error("no session"))
      )
    ).toBe(true);
    expect(
      saleMayBeRetried(
        "deposit",
        failed("deposit", "signing", answered("bad_transaction", 0))
      )
    ).toBe(true);
  });
});
