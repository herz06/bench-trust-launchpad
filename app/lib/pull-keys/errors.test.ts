import { describe, expect, test } from "bun:test";
import { FRAMED_APPROVAL_REFUSAL } from "./encoding";
import {
  SOLANA_ERROR__TRANSACTION__FAILED_TO_ESTIMATE_COMPUTE_LIMIT,
  SOLANA_ERROR__TRANSACTION__FAILED_WHEN_SIMULATING_TO_ESTIMATE_RESOURCE_LIMITS,
  SolanaError,
} from "@solana/kit";
import {
  KeyApprovalError,
  PasskeyChangeError,
  type PasskeyStage,
} from "./client";
import {
  PasskeyActionError,
  passkeyErrorMessage,
  passkeyFailureOf,
  passkeyMayBeRetried,
  runPasskeyAction,
} from "./errors";
import {
  TransactionSimulationError,
  TransactionTooLargeError,
} from "./transactions";

const SECRET = "the error's own words";
/** Bench's relay answering with a code. */
const answered = (code: string, status = 400, logs?: string[]) =>
  new PasskeyChangeError(code, SECRET, status, logs);
/** This page's own refusal. */
const own = (code: string) => new PasskeyChangeError(code, SECRET);
/** Bench's approval route answering with a code, or this page's check of its approval (`wrong_approval`). */
const notApproved = (code: string, status = 409) =>
  new KeyApprovalError(code, SECRET, status);
const unreached = () => new TypeError("Failed to fetch");
const failed = (stage: PasskeyStage | null, cause: unknown) =>
  new PasskeyActionError("replace", stage, cause);
/** The program's refusal as a simulation's logs carry it. */
const programLogs = (name: string) => [
  "Program log: Instruction: StartPullKeyRecovery",
  `Program log: AnchorError occurred. Error Code: ${name}. Error Number: 6009. Error Message: ${SECRET}.`,
];
/**
 * The simulation kit ran to measure the budget, which the transaction
 * failed with these logs: what kit itself throws then.
 */
function simulation(logs: string[]): TransactionSimulationError {
  return new TransactionSimulationError(
    new SolanaError(
      SOLANA_ERROR__TRANSACTION__FAILED_WHEN_SIMULATING_TO_ESTIMATE_RESOURCE_LIMITS,
      { logs, unitsConsumed: 5_000n, cause: new Error(SECRET) } as never
    )
  );
}
/** What kit throws where measuring the budget got no answer: says nothing about the change. */
function measuringFailed(): TransactionSimulationError {
  return new TransactionSimulationError(
    new SolanaError(
      SOLANA_ERROR__TRANSACTION__FAILED_TO_ESTIMATE_COMPUTE_LIMIT,
      {
        cause: new TypeError("Failed to fetch"),
      }
    )
  );
}

describe("running a change", () => {
  test("passes each stage on, and a failure says how far it had got", async () => {
    const seen: PasskeyStage[] = [];
    await runPasskeyAction(
      "set_up",
      async (onStage) => {
        onStage("preparing");
        onStage("signing");
        onStage("confirming");
      },
      (stage) => seen.push(stage)
    );
    expect(seen).toEqual(["preparing", "signing", "confirming"]);
    const cause = unreached();
    const error = await runPasskeyAction("cancel", async (onStage) => {
      onStage("preparing");
      throw cause;
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PasskeyActionError);
    expect(error).toMatchObject({ action: "cancel", stage: "preparing" });
    expect((error as PasskeyActionError).cause).toBe(cause);
    const early = await runPasskeyAction("replace", async () => {
      throw own("already_registered");
    }).catch((caught: unknown) => caught);
    expect(early).toMatchObject({ stage: null });
  });
});

describe("how a failed change ended", () => {
  test("this page's own refusals, made before a device or Bench is asked", () => {
    for (const code of [
      "already_set_up",
      "already_registered",
      "not_set_up",
      "no_replacement",
      // The chain's clock far ahead of the device's (the verification round's N-20).
      "clock_behind",
      // A first key or a replacement without a sign-in passkey.
      "not_sign_in_passkey",
      // Bench's payer from the chain: unread, or another than the config's
      // (the second review's H-37).
      "settings_unread",
      "wrong_payer",
    ]) {
      expect(passkeyFailureOf(failed(null, own(code)))).toEqual({
        kind: "own",
        code,
      });
      // A passkey that isn't the wallet's is found while preparing.
      expect(passkeyFailureOf(failed("preparing", own(code)))).toEqual({
        kind: "own",
        code,
      });
    }
  });

  test("while preparing: the device's prompt, the program's refusal in the simulation, a transaction too large, the network", () => {
    expect(
      passkeyFailureOf(
        failed(
          "preparing",
          new Error("The passkey prompt was cancelled or timed out")
        )
      )
    ).toEqual({
      kind: "device",
      sentence: "The passkey prompt was closed or ran out of time.",
    });
    // Bench shown inside another site's frame: the page's own sentence.
    expect(
      passkeyFailureOf(failed("preparing", new Error(FRAMED_APPROVAL_REFUSAL)))
    ).toEqual({ kind: "device", sentence: FRAMED_APPROVAL_REFUSAL });
    // A device's or a browser's own words are not passed on.
    expect(passkeyFailureOf(failed("preparing", new Error(SECRET)))).toEqual({
      kind: "device",
      sentence: null,
    });
    expect(
      passkeyFailureOf(
        failed("preparing", simulation(programLogs("WrongPasskeyChallenge")))
      )
    ).toEqual({ kind: "program", name: "WrongPasskeyChallenge" });
    expect(
      passkeyFailureOf(failed("preparing", simulation(["Program log: no"])))
    ).toEqual({ kind: "program", name: null });
    expect(
      passkeyFailureOf(
        failed("preparing", new TransactionTooLargeError(1300, 1232))
      )
    ).toEqual({ kind: "too_large" });
    expect(passkeyFailureOf(failed("preparing", unreached()))).toEqual({
      kind: "unreachable",
    });
    const rpc = Object.assign(new Error(SECRET), { name: "SolanaError" });
    expect(passkeyFailureOf(failed("preparing", rpc))).toEqual({
      kind: "unreachable",
    });
    // Measuring the budget got no answer: the network, not the program.
    expect(passkeyFailureOf(failed("preparing", measuringFailed()))).toEqual({
      kind: "unreachable",
    });
    expect(measuringFailed().simulated).toBe(false);
    expect(simulation([]).simulated).toBe(true);
    // The device answered with a passkey this wallet doesn't have.
    expect(
      passkeyFailureOf(failed("preparing", own("unknown_passkey")))
    ).toEqual({
      kind: "device",
      sentence:
        "That passkey doesn't approve pulls for this wallet: pick the one you sign in with. A passkey saved in a browser's password manager is offered only in that browser and wherever that manager syncs, so yours may be in another browser.",
    });
  });

  test("while preparing: Bench didn't approve the key, or its approval didn't hold up, by its code; an answer that can't be read is Bench out of reach", () => {
    for (const code of [
      "not_sign_in_passkey",
      // The route's, not this page's own `not_set_up`: the sign-up.
      "not_set_up",
      "signed_out",
      "not_in_network",
      "rate_limited",
      "unknown_member",
      "unavailable",
      "bad_request",
      "forbidden",
      "wrong_approval",
    ])
      expect(passkeyFailureOf(failed("preparing", notApproved(code)))).toEqual({
        kind: "refused",
        code,
      });
    expect(
      passkeyFailureOf(failed("preparing", notApproved("request_failed", 502)))
    ).toEqual({ kind: "unreachable" });
  });

  test("while signing: the wallet didn't sign, whatever it said", () => {
    for (const cause of [new Error(SECRET), unreached(), "no session"])
      expect(passkeyFailureOf(failed("signing", cause))).toEqual({
        kind: "not_signed",
      });
  });

  test("at the relay: a refusal before sending is one, by its code", () => {
    for (const code of [
      "bad_request",
      "forbidden",
      "signed_out",
      "not_in_network",
      "unknown_member",
      "bad_transaction",
      "wrong_wallet",
      "rate_limited",
      "not_set_up",
      // Another change of the member's was on its way: this one wasn't sent.
      "change_pending",
      // Bench's approval of a first key or a replacement didn't hold up.
      "missing_approval",
      "bad_approval",
      "approval_expired",
      "approval_unavailable",
      // Nothing was sent, or it landed and was refused: nothing changed.
      "simulation_unavailable",
      "failed_on_chain",
    ])
      expect(passkeyFailureOf(failed("confirming", answered(code)))).toEqual({
        kind: "refused",
        code,
      });
    // The relay's own simulation: the program's reason, from its logs.
    expect(
      passkeyFailureOf(
        failed(
          "confirming",
          answered("simulation_failed", 422, programLogs("UnknownPasskey"))
        )
      )
    ).toEqual({ kind: "program", name: "UnknownPasskey" });
    expect(
      passkeyFailureOf(failed("confirming", answered("simulation_failed", 422)))
    ).toEqual({ kind: "program", name: null });
  });

  test("at the relay: anything else leaves open whether it was sent", () => {
    for (const cause of [
      answered("send_failed", 502),
      answered("not_confirmed", 504),
      answered("request_failed", 504),
      answered("something_new", 500),
      unreached(),
      "not even an error",
    ])
      expect(passkeyFailureOf(failed("confirming", cause))).toEqual({
        kind: "maybe_sent",
      });
  });
});

describe("what the member is told", () => {
  test("never the error's own text, at any stage", () => {
    const stages: (PasskeyStage | null)[] = [
      null,
      "preparing",
      "signing",
      "confirming",
    ];
    const causes = [
      own("already_registered"),
      answered("wrong_wallet", 403),
      answered("send_failed", 502),
      answered("simulation_failed", 422, programLogs("Unheard")),
      simulation(programLogs("Unheard")),
      new Error(SECRET),
      unreached(),
    ];
    for (const stage of stages)
      for (const cause of causes)
        expect(passkeyErrorMessage(failed(stage, cause))).not.toContain(SECRET);
  });

  test("a refusal says why, and that nothing was changed", () => {
    expect(passkeyErrorMessage(failed(null, own("no_replacement")))).toBe(
      "No replacement is waiting. Nothing was changed."
    );
    expect(passkeyErrorMessage(failed(null, own("clock_behind")))).toBe(
      "This device's clock is behind the network's, so the passkey's approval would run out before the change lands. Set the clock to the right time, then try again. Nothing was changed."
    );
    // A sign-in passkey that is a pull key already.
    expect(passkeyErrorMessage(failed(null, own("already_registered")))).toBe(
      "That passkey approves pulls already. Nothing was changed."
    );
    expect(
      passkeyErrorMessage(failed("confirming", answered("not_in_network", 403)))
    ).toBe(
      "Passkeys are for members of the network: you need an invitation first. Nothing was changed."
    );
    expect(
      passkeyErrorMessage(failed("confirming", answered("bad_transaction")))
    ).toBe("Bench couldn't take this change. Nothing was changed.");
  });

  test("the program's reason in plain words, where this page knows it", () => {
    expect(
      passkeyErrorMessage(
        failed("preparing", simulation(programLogs("WrongPasskeyChallenge")))
      )
    ).toBe(
      "Your passkeys changed since this page last read them, so the approval no longer fits. Nothing was changed."
    );
    expect(
      passkeyErrorMessage(
        failed(
          "confirming",
          answered("simulation_failed", 422, programLogs("NoRecoveryPending"))
        )
      )
    ).toBe("No replacement is waiting. Nothing was changed.");
    expect(
      passkeyErrorMessage(
        failed("preparing", simulation(programLogs("Unheard")))
      )
    ).toBe(
      "The network refused this change before it was sent. Nothing was changed."
    );
    expect(
      passkeyErrorMessage(
        failed("preparing", simulation(programLogs("ApprovalTooLong")))
      )
    ).toBe(
      "This device's clock is ahead of the network's, so the passkey's approval would last too long. Set the clock right, then try again. Nothing was changed."
    );
  });

  test("the relay's own words for what it couldn't send or what landed refused, and for a member who hasn't finished signing up", () => {
    expect(
      passkeyErrorMessage(
        failed("confirming", answered("simulation_unavailable", 503))
      )
    ).toBe(
      "The network didn't answer, so the change wasn't sent. Nothing was changed."
    );
    expect(
      passkeyErrorMessage(
        failed("confirming", answered("failed_on_chain", 422))
      )
    ).toBe(
      "The network refused the change when it arrived. Nothing was changed."
    );
    expect(
      passkeyErrorMessage(failed("confirming", answered("not_set_up", 403)))
    ).toBe(
      "Finish signing up first: accept the terms and confirm your email address. Nothing was changed."
    );
    // And measuring that got no answer, while preparing.
    expect(passkeyErrorMessage(failed("preparing", measuringFailed()))).toBe(
      "The network couldn't be reached. Nothing was changed."
    );
  });

  test("a closed prompt, a wallet that didn't sign, a transaction too large, the network out of reach", () => {
    expect(
      passkeyErrorMessage(
        failed(
          "preparing",
          new Error("The passkey prompt was cancelled or timed out")
        )
      )
    ).toBe(
      "The passkey prompt was closed or ran out of time. Nothing was changed."
    );
    expect(passkeyErrorMessage(failed("preparing", new Error(SECRET)))).toBe(
      "The passkey's answer couldn't be used. Nothing was changed."
    );
    expect(passkeyErrorMessage(failed("signing", new Error(SECRET)))).toBe(
      "Your wallet didn't sign. If you signed in a while ago, sign in with X again. Nothing was changed."
    );
    expect(
      passkeyErrorMessage(
        failed("preparing", new TransactionTooLargeError(1300, 1232))
      )
    ).toBe(
      "The passkey's answer didn't fit into one transaction. Approve with the passkey again. Nothing was changed."
    );
    expect(passkeyErrorMessage(failed("preparing", unreached()))).toBe(
      "The network couldn't be reached. Nothing was changed."
    );
  });

  test("Bench's approval of the key: why it wasn't given, or didn't hold up, in plain words", () => {
    const told = (cause: unknown, stage: PasskeyStage | null = "preparing") =>
      passkeyErrorMessage(failed(stage, cause));
    expect(told(notApproved("not_sign_in_passkey"))).toBe(
      "Bench approves only your sign-in passkey for pulls. Nothing was changed."
    );
    // The same words where this page refuses before asking anyone.
    expect(told(own("not_sign_in_passkey"), null)).toBe(
      "Bench approves only your sign-in passkey for pulls. Nothing was changed."
    );
    // A first key only for an owner (N-07), a replacement only where Bench
    // can mail it to a confirmed address (N-22, kept by the re-check
    // round's 01-5).
    expect(told(notApproved("no_token"))).toBe(
      "Your passkey can be fully set up once you have a token on Bench. Nothing was changed."
    );
    expect(told(notApproved("no_address"))).toBe(
      "Bench mails every replacement to your confirmed email address, and you have none yet: confirm one in Settings first. Nothing was changed."
    );
    expect(told(notApproved("no_pull_key"))).toBe(
      "No passkey approves pulls for your wallet yet, so there is none to replace. Nothing was changed."
    );
    // A replacement by the key the wallet registers already (the re-check
    // round's 01-1): another try can't get past it.
    expect(told(notApproved("already_registered"))).toBe(
      "That passkey approves pulls for your wallet already, so there is nothing to replace. Nothing was changed."
    );
    expect(
      passkeyMayBeRetried(
        failed("preparing", notApproved("already_registered"))
      )
    ).toBe(false);
    expect(told(notApproved("not_set_up", 403))).toBe(
      "Finish signing up first: accept the terms and confirm your email address. Nothing was changed."
    );
    expect(told(notApproved("unavailable", 503))).toBe(
      "Bench can't approve passkeys for pulls right now. Try again later. Nothing was changed."
    );
    expect(told(notApproved("wrong_approval", 200))).toBe(
      "Bench's approval didn't fit this passkey, so your wallet signed nothing. Nothing was changed."
    );
    expect(told(notApproved("rate_limited", 429))).toBe(
      "Too many changes. Try again in a few minutes. Nothing was changed."
    );
    // And the relay's check of it.
    expect(told(answered("missing_approval"), "confirming")).toBe(
      "The change didn't carry Bench's approval of the passkey. Nothing was changed."
    );
    expect(told(answered("bad_approval"), "confirming")).toBe(
      "Bench's approval in the change didn't fit this passkey. Nothing was changed."
    );
    expect(told(answered("approval_expired"), "confirming")).toBe(
      "Bench's approval of the passkey ran out before the change was sent. Try again. Nothing was changed."
    );
    expect(told(answered("approval_unavailable", 503), "confirming")).toBe(
      "Bench couldn't check its approval of the passkey right now. Try again in a minute. Nothing was changed."
    );
    // The relay's margin before a passkey approval runs out (H-15): a
    // refusal before anything was sent, which another try gets past.
    const soon = answered("passkey_approval_expired");
    expect(told(soon, "confirming")).toBe(
      "The passkey's approval would run out before the change could land. Approve it again. Nothing was changed."
    );
    expect(passkeyMayBeRetried(failed("confirming", soon))).toBe(true);
  });

  test("the program's refusals of Bench's approval, in plain words", () => {
    const words: Record<string, string> = {
      MissingKeyApproval:
        "The change didn't carry Bench's approval of the passkey.",
      BadKeyApproval:
        "Bench's approval in the change isn't one for this change.",
      BadApprovalSignature: "Bench's approval in the change can't be read.",
      ApprovalNotForThisKey:
        "Bench's approval in the change is for another passkey.",
      ApprovalNotForThisWallet:
        "Bench's approval in the change is for another wallet.",
      WrongApprovalSigner:
        "Bench's approval in the change isn't signed with Bench's current key.",
      ApprovalSignerNotSet:
        "Bench can't approve passkeys for pulls on this network yet.",
      KeyApprovalExpired:
        "Bench's approval of the passkey ran out before the change arrived.",
      KeyApprovalTooLong:
        "Bench's approval of the passkey would last too long by the network's clock.",
      DurableNonceRefused:
        "This change can't be kept to be sent later: it must arrive while its signatures are fresh.",
    };
    for (const [name, sentence] of Object.entries(words)) {
      expect(
        passkeyErrorMessage(failed("preparing", simulation(programLogs(name))))
      ).toBe(`${sentence} Nothing was changed.`);
      expect(
        passkeyErrorMessage(
          failed(
            "confirming",
            answered("simulation_failed", 422, programLogs(name))
          )
        )
      ).toBe(`${sentence} Nothing was changed.`);
    }
  });

  test("a change that may have been sent is never said to have failed", () => {
    const told = passkeyErrorMessage(
      failed("confirming", answered("send_failed", 502))
    );
    expect(told).toBe(
      "The change was handed to Bench, but its confirmation didn't come back. It may still land: look at your passkeys on this page before you try again."
    );
    expect(told).not.toContain("Nothing was changed");
  });
});

describe("whether the pop-up offers to try again", () => {
  const may = (stage: PasskeyStage | null, cause: unknown) =>
    passkeyMayBeRetried(failed(stage, cause));

  test("never a change that may have been sent: a second try would set up another passkey", () => {
    expect(may("confirming", answered("send_failed", 502))).toBe(false);
    expect(may("confirming", answered("not_confirmed", 504))).toBe(false);
    expect(may("confirming", unreached())).toBe(false);
  });

  test("another change of the member's still on its way: said so, and not offered again until it has landed", () => {
    expect(
      passkeyErrorMessage(failed("confirming", answered("change_pending", 409)))
    ).toBe(
      "Another change of your passkeys is on its way. Look at your passkeys on this page once it has landed. Nothing was changed."
    );
    expect(may("confirming", answered("change_pending", 409))).toBe(false);
  });

  test("not after a refusal that stands", () => {
    expect(may(null, own("no_replacement"))).toBe(false);
    expect(may("preparing", own("already_registered"))).toBe(false);
    expect(may("confirming", answered("not_in_network", 403))).toBe(false);
    expect(may("confirming", answered("rate_limited", 429))).toBe(false);
    expect(may("preparing", simulation(programLogs("NoRecoveryPending")))).toBe(
      false
    );
    expect(may("preparing", simulation(programLogs("Unheard")))).toBe(false);
    expect(may("confirming", answered("not_set_up", 403))).toBe(false);
    // Bench approves no other passkey, and its approval didn't fit.
    expect(may(null, own("not_sign_in_passkey"))).toBe(false);
    for (const code of [
      "not_sign_in_passkey",
      "not_set_up",
      "rate_limited",
      "wrong_approval",
    ])
      expect(may("preparing", notApproved(code))).toBe(false);
    for (const code of ["missing_approval", "bad_approval"])
      expect(may("confirming", answered(code))).toBe(false);
    for (const name of [
      "MissingKeyApproval",
      "BadKeyApproval",
      "ApprovalNotForThisKey",
      "DurableNonceRefused",
    ])
      expect(may("preparing", simulation(programLogs(name)))).toBe(false);
  });

  test("after Bench's approval ran out, or couldn't be given or checked for now: a new try asks for a new one", () => {
    expect(may("preparing", notApproved("unavailable", 503))).toBe(true);
    expect(may("preparing", notApproved("request_failed", 502))).toBe(true);
    expect(may("confirming", answered("approval_expired"))).toBe(true);
    expect(may("confirming", answered("approval_unavailable", 503))).toBe(true);
    for (const name of [
      "KeyApprovalExpired",
      "KeyApprovalTooLong",
      "WrongApprovalSigner",
    ]) {
      expect(may("preparing", simulation(programLogs(name)))).toBe(true);
      expect(
        may("confirming", answered("simulation_failed", 422, programLogs(name)))
      ).toBe(true);
    }
  });

  test("after what changed nothing and may pass on a fresh read: the relay's RPC that didn't answer its simulation, a change that landed refused, the network's own refusal", () => {
    expect(may("confirming", answered("simulation_unavailable", 503))).toBe(
      true
    );
    expect(may("confirming", answered("failed_on_chain", 422))).toBe(true);
    // A refusal the program didn't name, such as a blockhash that ran out.
    expect(may("preparing", simulation(["Program log: no"]))).toBe(true);
    expect(may("confirming", answered("simulation_failed", 422))).toBe(true);
  });

  test("after an approval that no longer fitted or ran out, with a new one", () => {
    for (const name of [
      "WrongPasskeyChallenge",
      "ApprovalExpired",
      "PasskeyNotVerified",
      "ApprovalTooLong",
    ]) {
      expect(may("preparing", simulation(programLogs(name)))).toBe(true);
      expect(
        may("confirming", answered("simulation_failed", 422, programLogs(name)))
      ).toBe(true);
    }
  });

  test("after a closed prompt, a wallet that didn't sign, a transaction too large, and the network out of reach", () => {
    expect(
      may(
        "preparing",
        new Error("The passkey prompt was cancelled or timed out")
      )
    ).toBe(true);
    expect(may("preparing", new Error(SECRET))).toBe(true);
    expect(may("signing", new Error(SECRET))).toBe(true);
    expect(may("preparing", new TransactionTooLargeError(1300, 1232))).toBe(
      true
    );
    expect(may("preparing", unreached())).toBe(true);
    expect(may("preparing", measuringFailed())).toBe(true);
    // A passkey that isn't this wallet's: another can be picked.
    expect(may("preparing", own("unknown_passkey"))).toBe(true);
  });
});
