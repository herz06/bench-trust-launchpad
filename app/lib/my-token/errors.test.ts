import { describe, expect, test } from "bun:test";
import { ClaimFeesRequestError } from "../claim-fees/client";
import { CloseSaleRequestError } from "../close-sale/client";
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
        "That passkey isn't one of yours: pick another one. A passkey saved in a browser's password manager is offered only in that browser and wherever that manager syncs, so yours may be in another browser.",
    });
    // A device's own words never come through.
    expect(
      myTokenFailureOf(failed("pull", "preparing", new Error(SECRET)))
    ).toEqual({
      kind: "device",
      sentence: "The passkey's answer couldn't be used.",
    });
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
      ["close", close("stale_nonce"), "stale_nonce"],
      ["claim", claim("nothing_to_claim"), "nothing_to_claim"],
      ["claim", claim("claim_pending"), "claim_pending"],
      ["pull", pull("restart_pending"), "restart_pending"],
      ["pull", pull("not_sent", 503), "not_sent"],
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
      "Set up a passkey in Settings first: a sale can't be closed without one. Nothing was sent."
    );
    expect(
      myTokenErrorMessage(
        failed("claim", "confirming", claim("nothing_to_claim"))
      )
    ).toBe("No fees to claim right now. Nothing was claimed.");
    expect(
      myTokenErrorMessage(failed("pull", "confirming", pull("restart_pending")))
    ).toBe(
      "Your last pull's restart is still owed: no pull until it has run. Nothing was pulled."
    );
    expect(
      myTokenErrorMessage(
        failed("close", "preparing", close("wrong_transaction", 0))
      )
    ).toBe(
      "Bench prepared a transaction that isn't the close of your sale, so it wasn't signed. Nothing was sent."
    );
  });

  test("what may still land is never said to have failed", () => {
    const close_ = myTokenErrorMessage(
      failed("close", "confirming", close("request_failed", 0))
    );
    expect(close_).toContain("It may still land");
    expect(close_).not.toContain("Nothing");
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
    expect(may("pull", "confirming", pull("restart_pending"))).toBe(false);
    expect(may("close", "preparing", close("wrong_transaction", 0))).toBe(
      false
    );
    expect(may("close", "preparing", close("no_free_nonce"))).toBe(true);
    expect(may("close", "confirming", close("stale_nonce"))).toBe(true);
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

  test("after a wallet that didn't sign, or Bench out of reach before anything was sent", () => {
    expect(may("claim", "signing", new Error(SECRET))).toBe(true);
    expect(may("close", "preparing", close("request_failed", 0))).toBe(true);
  });
});
