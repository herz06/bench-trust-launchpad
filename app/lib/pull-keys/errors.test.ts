import { describe, expect, test } from "bun:test";
import { FRAMED_APPROVAL_REFUSAL } from "./encoding";
import {
  SOLANA_ERROR__TRANSACTION__FAILED_TO_ESTIMATE_COMPUTE_LIMIT,
  SOLANA_ERROR__TRANSACTION__FAILED_WHEN_SIMULATING_TO_ESTIMATE_RESOURCE_LIMITS,
  SolanaError,
} from "@solana/kit";
import { PasskeyChangeError, type PasskeyStage } from "./client";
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
const unreached = () => new TypeError("Failed to fetch");
const failed = (stage: PasskeyStage | null, cause: unknown) =>
  new PasskeyActionError("add", stage, cause);
/** The program's refusal as a simulation's logs carry it. */
const programLogs = (name: string) => [
  "Program log: Instruction: AddPullKey",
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
    const error = await runPasskeyAction("remove", async (onStage) => {
      onStage("preparing");
      throw cause;
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PasskeyActionError);
    expect(error).toMatchObject({ action: "remove", stage: "preparing" });
    expect((error as PasskeyActionError).cause).toBe(cause);
    const early = await runPasskeyAction("add", async () => {
      throw own("too_many");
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
      "too_many",
      "last_passkey",
      "not_registered",
      "no_replacement",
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
        "That passkey doesn't approve pulls for this wallet: pick one that does, as listed under Passkeys for pulls. A passkey saved in a browser's password manager is offered only in that browser and wherever that manager syncs, so yours may be in another browser.",
    });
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
      own("not_registered"),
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
    expect(passkeyErrorMessage(failed(null, own("last_passkey")))).toBe(
      "The only passkey can't be removed. Nothing was changed."
    );
    expect(passkeyErrorMessage(failed(null, own("too_many")))).toBe(
      "A wallet has at most 4 passkeys. Nothing was changed."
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
          answered("simulation_failed", 422, programLogs("LastPullKey"))
        )
      )
    ).toBe("The only passkey can't be removed. Nothing was changed.");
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
    expect(may(null, own("last_passkey"))).toBe(false);
    expect(may("preparing", own("not_registered"))).toBe(false);
    expect(may("confirming", answered("not_in_network", 403))).toBe(false);
    expect(may("confirming", answered("rate_limited", 429))).toBe(false);
    expect(may("preparing", simulation(programLogs("LastPullKey")))).toBe(
      false
    );
    expect(may("preparing", simulation(programLogs("Unheard")))).toBe(false);
    expect(may("confirming", answered("not_set_up", 403))).toBe(false);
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
