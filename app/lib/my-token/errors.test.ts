import { describe, expect, test } from "bun:test";
import { ClaimFeesRequestError } from "../claim-fees/client";
import { CloseSaleRequestError } from "../close-sale/client";
import { FRAMED_APPROVAL_REFUSAL } from "../pull-keys/encoding";
import { PullRequestError } from "../pull/client";
import {
  MyTokenActionError,
  myTokenErrorMessage,
  myTokenFailureOf,
  myTokenMayBeRetried,
  PullEndedError,
  runMyTokenAction,
  type MyTokenAction,
  type MyTokenStage,
} from "./errors";

const SECRET = "the error's own words";
const close = (code: string, status = 409) =>
  new CloseSaleRequestError(code, SECRET, status);
const claim = (code: string, status = 409) =>
  new ClaimFeesRequestError(code, SECRET, status);
const pull = (code: string, status = 409) =>
  new PullRequestError(code, SECRET, status);
const failed = (
  action: MyTokenAction,
  stage: MyTokenStage | null,
  cause: unknown
) => new MyTokenActionError(action, stage, cause);

describe("running an action", () => {
  test("passes each stage on, returns what the action gives, and a failure says how far it got", async () => {
    const seen: MyTokenStage[] = [];
    expect(
      await runMyTokenAction(
        "claim",
        async (onStage) => {
          onStage("preparing");
          onStage("signing");
          onStage("confirming");
          return "claimed";
        },
        (stage) => seen.push(stage)
      )
    ).toBe("claimed");
    expect(seen).toEqual(["preparing", "signing", "confirming"]);
    const error = await runMyTokenAction("close", async (onStage) => {
      onStage("preparing");
      throw close("empty_sale");
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(MyTokenActionError);
    expect(error).toMatchObject({ action: "close", stage: "preparing" });
  });
});

describe("how a failed action ended", () => {
  test("while preparing: Bench's refusal, the browser's refusal of what Bench prepared, no answer", () => {
    expect(
      myTokenFailureOf(failed("close", "preparing", close("empty_sale")))
    ).toEqual({
      kind: "refused",
      code: "empty_sale",
    });
    expect(
      myTokenFailureOf(
        failed("claim", "preparing", claim("wrong_transaction", 0))
      )
    ).toEqual({ kind: "refused", code: "wrong_transaction" });
    expect(
      myTokenFailureOf(failed("close", "preparing", close("request_failed", 0)))
    ).toEqual({ kind: "unreachable" });
  });

  test("a pull while preparing: the passkey prompt, a passkey that isn't the owner's", () => {
    expect(
      myTokenFailureOf(
        failed(
          "pull",
          "preparing",
          new Error("The passkey prompt was cancelled or timed out")
        )
      )
    ).toEqual({
      kind: "device",
      sentence: "The passkey prompt was closed or ran out of time.",
    });
    expect(
      myTokenFailureOf(failed("pull", "preparing", pull("unknown_passkey", 0)))
    ).toEqual({
      kind: "device",
      sentence:
        "That passkey isn't yours: use your own. A passkey saved in a browser's password manager is offered only in that browser and wherever that manager syncs, so yours may be in another browser.",
    });
    // A device's own words never come through.
    expect(
      myTokenFailureOf(failed("pull", "preparing", new Error(SECRET)))
    ).toEqual({
      kind: "device",
      sentence: "The passkey's answer couldn't be used.",
    });
    // An approval made while Bench was shown inside another site: the
    // browser's own refusal, in its own plain words.
    expect(
      myTokenErrorMessage(
        failed("pull", "preparing", new Error(FRAMED_APPROVAL_REFUSAL))
      )
    ).toBe(
      "Passkey approvals for Bench can't be made while Bench is shown inside another website. Open Bench directly, then try again. Nothing was pulled."
    );
  });

  test("a pull from a wallet that holds too little: refused before any stage, nothing asked of anyone", () => {
    expect(
      myTokenFailureOf(failed("pull", null, pull("wallet_short", 0)))
    ).toEqual({ kind: "refused", code: "wallet_short" });
    expect(
      myTokenErrorMessage(failed("pull", null, pull("wallet_short", 0)))
    ).toBe(
      "Your wallet holds too little to pull: the pull's network fee is paid from it. Deposit some SOL first. Nothing was pulled."
    );
  });

  test("a pull or a claim for a wallet that isn't a plain wallet any more: refused, the pull before any stage, the claim also at the relay; never offered again", () => {
    expect(
      myTokenFailureOf(failed("pull", null, pull("wallet_not_plain", 0)))
    ).toEqual({ kind: "refused", code: "wallet_not_plain" });
    expect(
      myTokenErrorMessage(failed("pull", null, pull("wallet_not_plain", 0)))
    ).toBe(
      "Your wallet can't receive SOL from Bench any more, so a pull's SOL would stay in your token's vault. Nothing was pulled."
    );
    for (const stage of ["preparing", "confirming"] as const) {
      const error = failed("claim", stage, claim("owner_not_wallet"));
      expect(myTokenFailureOf(error)).toEqual({
        kind: "refused",
        code: "owner_not_wallet",
      });
      expect(myTokenErrorMessage(error)).toBe(
        "Your wallet can't receive SOL from Bench any more, so your fees stay where they are. Nothing was claimed."
      );
      expect(myTokenMayBeRetried(error)).toBe(false);
    }
    expect(
      myTokenMayBeRetried(failed("pull", null, pull("wallet_not_plain", 0)))
    ).toBe(false);
  });

  test("while signing: the wallet didn't sign", () => {
    for (const action of ["close", "claim", "pull"] as const)
      expect(
        myTokenFailureOf(failed(action, "signing", new Error(SECRET)))
      ).toEqual({
        kind: "not_signed",
      });
  });

  test("at the relay: refused before sending, by each action's own codes", () => {
    for (const [action, cause, code] of [
      ["close", close("no_pull_key"), "no_pull_key"],
      ["close", close("not_set_up", 403), "not_set_up"],
      ["close", close("empty_sale"), "empty_sale"],
      ["close", close("rate_limited", 429), "rate_limited"],
      ["close", close("closes_paused", 429), "closes_paused"],
      ["claim", claim("nothing_to_claim"), "nothing_to_claim"],
      ["claim", claim("claim_pending"), "claim_pending"],
      ["claim", claim("retired", 410), "retired"],
      ["pull", pull("retired", 410), "retired"],
      ["pull", pull("not_sent", 503), "not_sent"],
      ["pull", pull("payer_changed", 422), "payer_changed"],
    ] as const)
      expect(myTokenFailureOf(failed(action, "confirming", cause))).toEqual({
        kind: "refused",
        code,
      });
  });

  test("at the relay: landed and refused, and anything else may still land", () => {
    expect(
      myTokenFailureOf(failed("close", "confirming", close("close_failed")))
    ).toEqual({ kind: "landed_refused" });
    expect(
      myTokenFailureOf(failed("claim", "confirming", claim("claim_failed")))
    ).toEqual({ kind: "landed_refused" });
    for (const [action, cause] of [
      ["close", close("send_failed", 502)],
      ["close", close("request_failed", 0)],
      ["close", close("not_confirmed", 0)],
      // Another request of the owner's is still sending a close: not a
      // refusal, and nothing says it won't land.
      ["close", close("close_pending")],
      // The durable nonce's codes are gone: not taken for a refusal.
      ["close", close("stale_nonce")],
      ["close", close("nonce_taken")],
      ["claim", claim("not_confirmed", 504)],
      ["claim", claim("send_failed", 502)],
      ["claim", claim("request_failed", 0)],
      ["pull", pull("send_failed", 502)],
      ["pull", pull("request_failed", 0)],
      // A code one action knows isn't taken for another's.
      ["claim", close("empty_sale")],
      ["pull", new Error(SECRET)],
    ] as const)
      expect(myTokenFailureOf(failed(action, "confirming", cause))).toEqual({
        kind: "maybe_sent",
      });
  });

  test("a close whose every try ran out before a block took it: nothing changed", () => {
    for (const stage of ["confirming", "preparing", "signing"] as const)
      expect(
        myTokenFailureOf(failed("close", stage, close("expired")))
      ).toEqual({ kind: "expired" });
    // Only a close's: the claim's relay has no such answer.
    expect(
      myTokenFailureOf(failed("claim", "confirming", claim("expired")))
    ).toEqual({ kind: "maybe_sent" });
  });

  test("a close whose time was up while Bench's answers left it open may still land, at any stage it came in", () => {
    for (const stage of ["confirming", "preparing", "signing", null] as const)
      expect(
        myTokenFailureOf(failed("close", stage, close("not_confirmed", 0)))
      ).toEqual({ kind: "maybe_sent" });
  });

  test("a pull's relay answered how it ended", () => {
    expect(
      myTokenFailureOf(
        failed(
          "pull",
          "confirming",
          new PullEndedError({ status: "failed", signature: "s" })
        )
      )
    ).toEqual({ kind: "landed_refused" });
    expect(
      myTokenFailureOf(
        failed("pull", "confirming", new PullEndedError({ status: "expired" }))
      )
    ).toEqual({ kind: "expired" });
    expect(
      myTokenFailureOf(
        failed(
          "pull",
          "confirming",
          new PullEndedError({ status: "unknown", signature: "s" })
        )
      )
    ).toEqual({ kind: "maybe_sent" });
  });
});

describe("what the owner is told", () => {
  test("never the error's own text", () => {
    for (const action of ["close", "claim", "pull"] as const)
      for (const stage of [null, "preparing", "signing", "confirming"] as const)
        for (const cause of [
          close("send_failed", 502),
          close("expired"),
          close("not_confirmed", 0),
          claim("whatever_new"),
          pull("not_sent", 503),
          new Error(SECRET),
          "not even an error",
        ])
          expect(
            myTokenErrorMessage(failed(action, stage, cause))
          ).not.toContain(SECRET);
  });

  test("a refusal says why, and that nothing happened", () => {
    expect(
      myTokenErrorMessage(failed("close", "preparing", close("no_pull_key")))
    ).toBe(
      "Activate your passkey in Settings first: a sale can't be closed without it. Nothing was sent."
    );
    expect(
      myTokenErrorMessage(
        failed("claim", "confirming", claim("nothing_to_claim"))
      )
    ).toBe("No fees to claim right now. Nothing was claimed.");
    expect(
      myTokenErrorMessage(failed("pull", "confirming", pull("retired", 410)))
    ).toBe(
      "This test token was retired when Bench moved to DLMM Pro. It can't be traded, claimed or pulled here any more. Nothing was pulled."
    );
    expect(
      myTokenErrorMessage(
        failed("pull", "confirming", pull("payer_changed", 422))
      )
    ).toBe(
      "Bench's check found the pull would move SOL of Bench's own, so Bench didn't send it. Nothing was pulled."
    );
    expect(
      myTokenErrorMessage(
        failed("close", "preparing", close("wrong_transaction", 0))
      )
    ).toBe(
      "Bench prepared a transaction that isn't the close of your sale, so it wasn't signed. Nothing was sent."
    );
    // The page's own refusal, before Bench is asked: the payer a close is
    // held to couldn't be read from the chain.
    expect(
      myTokenErrorMessage(failed("close", null, close("settings_unread", 0)))
    ).toBe(
      "Bench's settings couldn't be read from the network, so a close couldn't be checked. Try again in a moment. Nothing was sent."
    );
  });

  test("closes paused after several landed refused: said plainly at either stage, nothing sent, and not offered again", () => {
    const text =
      "Several of your closes landed and were refused, so Bench has paused closing your sale for up to a day. Try again tomorrow. Nothing was sent.";
    // Prepare refuses it, and so does the relay for a close prepared before.
    for (const stage of ["preparing", "confirming"] as const) {
      const error = failed("close", stage, close("closes_paused", 429));
      expect(myTokenErrorMessage(error)).toBe(text);
      // Another press today would be refused the same way.
      expect(myTokenMayBeRetried(error)).toBe(false);
    }
    // It is the close's alone: from a claim's or a pull's relay it is no
    // answer Bench gives, so what became of those isn't known.
    expect(
      myTokenFailureOf(failed("claim", "confirming", claim("closes_paused")))
    ).toEqual({ kind: "maybe_sent" });
    expect(
      myTokenFailureOf(failed("pull", "confirming", pull("closes_paused")))
    ).toEqual({ kind: "maybe_sent" });
  });

  test("closing paused for everyone: said plainly at either stage, nothing sent, and not offered again", () => {
    const text =
      "Closing is paused for a few days while Bench updates for a change at Meteora. Your sale stays open. Nothing was sent.";
    // Prepare refuses it, and so does the relay for a close prepared before the pause.
    for (const stage of ["preparing", "confirming"] as const) {
      const error = failed("close", stage, close("all_closes_paused", 503));
      expect(myTokenFailureOf(error)).toEqual({
        kind: "refused",
        code: "all_closes_paused",
      });
      expect(myTokenErrorMessage(error)).toBe(text);
      // Another press would be refused the same way until the pause ends.
      expect(myTokenMayBeRetried(error)).toBe(false);
    }
    // It is the close's alone.
    expect(
      myTokenFailureOf(
        failed("claim", "confirming", claim("all_closes_paused"))
      )
    ).toEqual({ kind: "maybe_sent" });
    expect(
      myTokenFailureOf(failed("pull", "confirming", pull("all_closes_paused")))
    ).toEqual({ kind: "maybe_sent" });
  });

  test("a claim whose payer couldn't be checked, or isn't Bench's: said so (H-37)", () => {
    expect(
      myTokenErrorMessage(failed("claim", null, claim("settings_unread")))
    ).toContain(
      "Bench's settings couldn't be read from the network, so the claim couldn't be checked."
    );
    expect(
      myTokenErrorMessage(failed("claim", null, claim("wrong_payer")))
    ).toContain(
      "Bench prepared a transaction paid by an account that isn't Bench's payer, so it wasn't signed."
    );
  });

  test("a claim of a pool DLMM Pro opened: refused for that reason, and nothing was claimed", () => {
    expect(
      myTokenFailureOf(failed("claim", "preparing", claim("claims_ended")))
    ).toEqual({ kind: "refused", code: "claims_ended" });
    expect(
      myTokenErrorMessage(failed("claim", "confirming", claim("claims_ended")))
    ).toBe(
      "Your pool was opened to everyone: fees can no longer be claimed. Nothing was claimed."
    );
  });

  test("a claim or a pull while Meteora's switch over the whole of DLMM Pro is off: refused as paused, said in the page's own words, and not offered again until the page reads it on", () => {
    for (const stage of ["preparing", "confirming"] as const) {
      const claimed = failed("claim", stage, claim("claims_paused", 503));
      expect(myTokenFailureOf(claimed)).toEqual({
        kind: "refused",
        code: "claims_paused",
      });
      expect(myTokenErrorMessage(claimed)).toBe(
        "Fee claims are paused at Meteora right now. Your fees keep adding up and can be claimed once it reopens. Nothing was claimed."
      );
      expect(myTokenMayBeRetried(claimed)).toBe(false);
    }
    const pulled = failed("pull", "confirming", pull("pool_paused", 503));
    expect(myTokenFailureOf(pulled)).toEqual({
      kind: "refused",
      code: "pool_paused",
    });
    expect(myTokenErrorMessage(pulled)).toBe(
      "Your token's pool is paused right now, so you can't pull until it reopens. Nothing was pulled."
    );
    expect(myTokenMayBeRetried(pulled)).toBe(false);
  });

  test("a claim past Bench's payer budget for the day (N-07): refused before sending, said plainly, nothing claimed", () => {
    const error = failed("claim", "confirming", claim("over_budget", 503));
    expect(myTokenFailureOf(error)).toEqual({
      kind: "refused",
      code: "over_budget",
    });
    expect(myTokenErrorMessage(error)).toBe(
      "Bench has paid for as many claims as it can today. Your fees stay where they are: claim them tomorrow. Nothing was claimed."
    );
  });

  test("a close that ran out each time it was sent: sent, but nothing changed", () => {
    const told = myTokenErrorMessage(
      failed("close", "confirming", close("expired"))
    );
    expect(told).toBe(
      "The network didn't take your close, so nothing changed. Try again."
    );
    expect(told).not.toContain("Nothing was sent");
  });

  test("what may still land is never said to have failed", () => {
    // The close client asks again on request_failed, send_failed and
    // close_pending (another request of the owner's still sending a close),
    // and ends as not_confirmed: were one of them to come through, it is
    // read the same way.
    for (const cause of [
      close("request_failed", 0),
      close("send_failed", 502),
      close("close_pending"),
      close("not_confirmed", 0),
    ]) {
      const close_ = myTokenErrorMessage(failed("close", "confirming", cause));
      expect(close_).toBe(
        "Your close was handed to Bench, but whether it landed isn't known yet. It may still land in the next minute or two: reload the page then."
      );
      expect(close_).not.toContain("Nothing");
    }
    expect(
      myTokenErrorMessage(
        failed("claim", "confirming", claim("not_confirmed", 504))
      )
    ).toContain("look at what is left to claim before you claim again");
    expect(
      myTokenErrorMessage(
        failed(
          "pull",
          "confirming",
          new PullEndedError({ status: "unknown", signature: "s" })
        )
      )
    ).toBe(
      "The pull was handed to Bench, but whether it landed isn't known. Reload the page before you pull again."
    );
    expect(
      myTokenErrorMessage(
        failed("pull", "confirming", new PullEndedError({ status: "expired" }))
      )
    ).toBe(
      "No block took the pull before it ran out, so nothing happened. You can pull again."
    );
  });
});

describe("whether the pop-up offers to try again", () => {
  const may = (
    action: MyTokenAction,
    stage: MyTokenStage | null,
    cause: unknown
  ) => myTokenMayBeRetried(failed(action, stage, cause));

  test("never what may still land or did land", () => {
    expect(may("close", "confirming", close("send_failed", 502))).toBe(false);
    expect(may("close", "confirming", close("not_confirmed", 0))).toBe(false);
    expect(may("close", "confirming", close("close_pending"))).toBe(false);
    expect(may("claim", "confirming", claim("not_confirmed", 504))).toBe(false);
    expect(may("pull", "confirming", pull("request_failed", 0))).toBe(false);
    expect(may("close", "confirming", close("close_failed"))).toBe(false);
    expect(
      may(
        "pull",
        "confirming",
        new PullEndedError({ status: "failed", signature: "s" })
      )
    ).toBe(false);
  });

  test("not after a refusal that stands; yes after one that changes on a new try", () => {
    expect(may("close", "preparing", close("no_pull_key"))).toBe(false);
    expect(may("claim", "confirming", claim("nothing_to_claim"))).toBe(false);
    expect(may("pull", "confirming", pull("retired", 410))).toBe(false);
    expect(may("claim", "confirming", claim("retired", 410))).toBe(false);
    expect(may("close", "preparing", close("wrong_transaction", 0))).toBe(
      false
    );
    expect(may("close", "preparing", close("payer_low", 503))).toBe(true);
    expect(may("close", "confirming", close("unavailable", 503))).toBe(true);
    // The durable nonce's codes are gone: nothing about them is passing.
    expect(may("close", "preparing", close("no_free_nonce", 503))).toBe(false);
    // The pop-up would ask again with what the page read before: Close asks
    // with the next read instead.
    expect(may("close", null, close("settings_unread", 0))).toBe(false);
  });

  test("never a pull: it starts anew from the page, which reads again first", () => {
    for (const [stage, cause] of [
      ["confirming", pull("not_sent", 503)],
      ["preparing", new Error("The passkey prompt was cancelled or timed out")],
      ["preparing", pull("unknown_passkey", 0)],
      ["preparing", pull("too_slow", 0)],
      ["signing", new Error(SECRET)],
      ["confirming", new PullEndedError({ status: "expired" })],
    ] as const)
      expect(may("pull", stage, cause)).toBe(false);
  });

  test("a pull that took longer than what it is built from lasts: stopped before Bench, at either stage", () => {
    for (const stage of ["preparing", "signing"] as const) {
      expect(
        myTokenFailureOf(failed("pull", stage, pull("too_slow", 0)))
      ).toEqual({ kind: "refused", code: "too_slow" });
      expect(
        myTokenErrorMessage(failed("pull", stage, pull("too_slow", 0)))
      ).toBe(
        "The pull took longer to approve than what it is built from lasts, so it was stopped before it reached Bench. Press Pull again. Nothing was pulled."
      );
    }
  });

  // The verification round's N-20: the chain's clock, as the browser's RPC
  // answers it, far ahead of the device's.
  test("a device clock behind the network's: refused while preparing, nothing pulled", () => {
    const error = failed("pull", "preparing", pull("clock_behind", 0));
    expect(myTokenFailureOf(error)).toEqual({
      kind: "refused",
      code: "clock_behind",
    });
    expect(myTokenErrorMessage(error)).toBe(
      "This device's clock is behind the network's, so the passkey's approval would run out before the pull lands. Set the clock to the right time, then press Pull again. Nothing was pulled."
    );
  });

  test("after a wallet that didn't sign, or Bench out of reach before anything was sent", () => {
    expect(may("claim", "signing", new Error(SECRET))).toBe(true);
    expect(may("close", "preparing", close("request_failed", 0))).toBe(true);
  });

  test("after a close that ran out each time it was sent: it can never land, so a new one may be tried", () => {
    for (const stage of ["confirming", "preparing", "signing"] as const)
      expect(may("close", stage, close("expired"))).toBe(true);
  });
});
