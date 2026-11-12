/**
 * What the Settings page tells a member when a change of their passkeys
 * didn't go through, in plain words, and whether the pop-up may offer to
 * try it again (client.ts makes the changes). Never an error's own text:
 * a node's, a browser's or a device's words can hold anything.
 *
 * A change runs in three stages: the passkey and the transaction
 * ("preparing"), the wallet's signature ("signing", not for stopping a
 * replacement), and Bench's relay ("confirming"). What a failure means
 * follows from the stage it came in:
 * - while preparing, nothing was signed by the wallet and nothing was sent.
 *   The device may have made a new passkey that is now registered nowhere:
 *   it does no harm and can be deleted on the device.
 * - while signing, nothing was sent;
 * - at the relay, Bench either refused before sending, which its codes
 *   say, or the change may have been sent and may still land.
 */
import { PasskeyChangeError, type PasskeyStage } from "./client";
import {
  TransactionSimulationError,
  TransactionTooLargeError,
} from "./transactions";

export type PasskeyAction = "set_up" | "add" | "remove" | "replace" | "cancel";

/** A change of the passkeys that failed, with the stage it had reached. */
export class PasskeyActionError extends Error {
  constructor(
    readonly action: PasskeyAction,
    /** The stage that was under way; null if none had begun. */
    readonly stage: PasskeyStage | null,
    /** What failed. */
    readonly cause: unknown
  ) {
    super(
      `The passkey change ${action} failed${stage ? ` while ${stage}` : ""}`
    );
    this.name = "PasskeyActionError";
  }
}

/**
 * Runs a change: `act` is given what to pass to client.ts as `onStage`. A
 * failure comes out as a `PasskeyActionError` that says how far it had got.
 */
export async function runPasskeyAction(
  action: PasskeyAction,
  act: (onStage: (stage: PasskeyStage) => void) => Promise<unknown>,
  reached?: (stage: PasskeyStage) => void
): Promise<void> {
  let stage: PasskeyStage | null = null;
  try {
    await act((next) => {
      stage = next;
      reached?.(next);
    });
  } catch (cause) {
    throw new PasskeyActionError(action, stage, cause);
  }
}

/**
 * The relay's answers that say it refused before it sent anything
 * (app/lib/server/relay-handler.ts, pull-key-relay.ts). Any other answer at
 * that stage, and no answer at all, leaves open whether the change was
 * sent: `send_failed` covers a send that timed out and a confirmation that
 * didn't come in time.
 */
const REFUSED_BEFORE_SENDING: ReadonlySet<string> = new Set([
  "bad_request",
  "forbidden",
  "signed_out",
  "not_in_network",
  "unknown_member",
  "bad_transaction",
  "wrong_wallet",
  "rate_limited",
  "simulation_failed",
]);

/** The program's refusals a member can do something about, by the name its log gives them. */
const PROGRAM_REFUSALS: Readonly<Record<string, string>> = {
  WrongPasskeyChallenge:
    "Your passkeys changed since this page last read them, so the approval no longer fits.",
  ApprovalExpired: "The passkey's approval ran out before it could be used.",
  UnknownPasskey: "That passkey isn't one of this wallet's.",
  PullKeyNotRegistered: "That passkey isn't one of this wallet's.",
  PullKeyAlreadyRegistered: "That passkey is set up already.",
  TooManyPullKeys: "A wallet has at most 4 passkeys.",
  LastPullKey: "The only passkey can't be removed.",
  NoRecoveryPending: "No replacement is waiting.",
  PasskeyNotVerified:
    "The device didn't confirm that it was you, with a PIN, a fingerprint or a face.",
};
/** The refusals of the program that another try, with a new approval, gets past. */
const PASSING_PROGRAM_REFUSALS: ReadonlySet<string> = new Set([
  "WrongPasskeyChallenge",
  "ApprovalExpired",
  "PasskeyNotVerified",
]);

/** The device's refusals as webauthn.ts words them: fixed sentences of this repo's own. */
const DEVICE_REFUSALS: Readonly<Record<string, string>> = {
  "The passkey prompt was cancelled or timed out":
    "The passkey prompt was closed or ran out of time.",
  "This device already has that passkey":
    "This device already has that passkey.",
  "Passkeys don't work on this address (check the origin)":
    "Passkeys don't work on this address.",
  "This browser doesn't support passkeys":
    "This browser doesn't support passkeys.",
};

/** The name of the program's error in a simulation's logs; null if it names none. */
function programRefusalIn(logs: readonly string[] | undefined): string | null {
  for (const line of logs ?? []) {
    const named = /Error Code: ([A-Za-z0-9]+)/.exec(line);
    if (named) return named[1];
  }
  return null;
}

/**
 * How a failed change ended:
 * - `own`: this page's own refusal, before anything was asked of anyone;
 * - `refused`: Bench said no before anything was sent, with its code;
 * - `program`: the program would refuse the transaction (found while its
 *   budget was measured, or by Bench's relay): `name` is the program's own
 *   name for the reason, null if it gave none;
 * - `device`: the passkey prompt ended without a signature; `sentence` is
 *   what to say, null for a reason this page doesn't know;
 * - `too_large`: the passkey's answer didn't fit into one transaction;
 * - `not_signed`: the member's wallet didn't sign;
 * - `unreachable`: the network or Bench couldn't be asked while preparing;
 * - `maybe_sent`: it was handed to the relay, and what became of it isn't
 *   known.
 */
export type PasskeyFailure =
  | { kind: "own"; code: string }
  | { kind: "refused"; code: string }
  | { kind: "program"; name: string | null }
  | { kind: "device"; sentence: string | null }
  | { kind: "too_large" }
  | { kind: "not_signed" }
  | { kind: "unreachable" }
  | { kind: "maybe_sent" };

/** This page's own refusals (client.ts), made before a device or Bench is asked. */
const OWN: ReadonlySet<string> = new Set([
  "already_set_up",
  "not_set_up",
  "too_many",
  "last_passkey",
  "not_registered",
  "no_replacement",
]);

/** What a failure was, from the error and the stage it came in. */
export function passkeyFailureOf(error: unknown): PasskeyFailure {
  const stage = error instanceof PasskeyActionError ? error.stage : null;
  const cause = error instanceof PasskeyActionError ? error.cause : error;
  const code = cause instanceof PasskeyChangeError ? cause.code : null;
  if (stage === "confirming") {
    if (code === "simulation_failed")
      return {
        kind: "program",
        name: programRefusalIn((cause as PasskeyChangeError).logs),
      };
    return code !== null && REFUSED_BEFORE_SENDING.has(code)
      ? { kind: "refused", code }
      : { kind: "maybe_sent" };
  }
  if (stage === "signing") return { kind: "not_signed" };
  // Before any stage, or while preparing.
  if (code !== null)
    return OWN.has(code) ? { kind: "own", code } : { kind: "unreachable" };
  if (cause instanceof TransactionSimulationError)
    return { kind: "program", name: programRefusalIn(cause.logs) };
  if (cause instanceof TransactionTooLargeError) return { kind: "too_large" };
  if (stage === null) return { kind: "unreachable" };
  // While preparing, what is left is the device, or the chain's reads.
  const said = cause instanceof Error ? cause.message : "";
  if (Object.hasOwn(DEVICE_REFUSALS, said))
    return { kind: "device", sentence: DEVICE_REFUSALS[said] };
  return isNetworkFailure(cause)
    ? { kind: "unreachable" }
    : { kind: "device", sentence: null };
}

/** Whether `cause` is a request that got no answer: fetch's own failure, or kit's for an RPC call. */
function isNetworkFailure(cause: unknown): boolean {
  if (cause instanceof TypeError) return true;
  const name = (cause as { name?: unknown } | null)?.name;
  return (
    name === "SolanaError" || name === "TimeoutError" || name === "AbortError"
  );
}

const NOTHING = "Nothing was changed.";

function ownText(code: string): string {
  switch (code) {
    case "already_set_up":
      return "A passkey is set up already.";
    case "not_set_up":
      return "No passkey is set up yet.";
    case "too_many":
      return "A wallet has at most 4 passkeys.";
    case "last_passkey":
      return "The only passkey can't be removed.";
    case "no_replacement":
      return "No replacement is waiting.";
    default:
      return "That passkey isn't one of this wallet's.";
  }
}

function refusalText(code: string): string {
  switch (code) {
    case "signed_out":
      return "You aren't signed in any more. Sign in with X again.";
    case "not_in_network":
      return "Passkeys are for members of the network: you need an invitation first.";
    case "wrong_wallet":
      return "Passkeys are changed only with your own wallet.";
    case "rate_limited":
      return "Too many changes. Try again in a few minutes.";
    default:
      return "Bench couldn't take this change.";
  }
}

/** What to tell the member about a change of their passkeys that failed. */
export function passkeyErrorMessage(error: unknown): string {
  const failure = passkeyFailureOf(error);
  switch (failure.kind) {
    case "own":
      return `${ownText(failure.code)} ${NOTHING}`;
    case "refused":
      return `${refusalText(failure.code)} ${NOTHING}`;
    case "program":
      return `${
        (failure.name !== null && PROGRAM_REFUSALS[failure.name]) ||
        "The network would refuse this change, so it wasn't sent."
      } ${NOTHING}`;
    case "device":
      return `${failure.sentence ?? "The passkey didn't sign."} ${NOTHING}`;
    case "too_large":
      return `The passkey's answer didn't fit into one transaction. Approve with the passkey again. ${NOTHING}`;
    case "not_signed":
      return `Your wallet didn't sign. If you signed in a while ago, sign in with X again. ${NOTHING}`;
    case "unreachable":
      return `The network couldn't be reached. ${NOTHING}`;
    case "maybe_sent":
      return "The change was handed to Bench, but its confirmation didn't come back. It may still land: look at your passkeys on this page before you try again.";
  }
}

/**
 * Whether the pop-up may offer to try the same change again.
 * - Never one that may have been sent: it may still land, and a second try
 *   would set up another passkey beside it.
 * - Not after a refusal that another try can't get past.
 * - After a closed prompt, a wallet that didn't sign, a network that
 *   couldn't be reached, and an approval that no longer fitted: yes. A try
 *   that makes a new passkey makes another one on the device each time.
 */
export function passkeyMayBeRetried(error: unknown): boolean {
  const failure = passkeyFailureOf(error);
  switch (failure.kind) {
    case "maybe_sent":
    case "own":
    case "refused":
      return false;
    case "program":
      return (
        failure.name !== null && PASSING_PROGRAM_REFUSALS.has(failure.name)
      );
    case "device":
    case "too_large":
    case "not_signed":
    case "unreachable":
      return true;
  }
}
