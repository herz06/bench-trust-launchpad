/**
 * What the Settings page tells a member when a change of their passkeys
 * didn't go through, in plain words, and whether the pop-up may offer to
 * try it again (client.ts makes the changes). Never an error's own text:
 * a node's, a browser's or a device's words can hold anything.
 *
 * A change runs in three stages: the passkey and the transaction
 * ("preparing"; for a first key and a replacement, Bench's approval of the
 * key too), the wallet's signature ("signing", not for stopping a
 * replacement), and Bench's relay ("confirming"). What a failure means
 * follows from the stage it came in:
 * - while preparing, nothing was signed by the wallet and nothing was sent.
 *   The device may have made a new passkey that is now registered nowhere:
 *   it does no harm and can be deleted on the device. Bench may have said
 *   no to approving the key (client.ts: KeyApprovalError).
 * - while signing, nothing was sent;
 * - at the relay, Bench either refused before sending, which its codes
 *   say, or the change may have been sent and may still land.
 */
import {
  KeyApprovalError,
  PasskeyChangeError,
  type PasskeyStage,
} from "./client";
import { FRAMED_APPROVAL_REFUSAL } from "./encoding";
import {
  TransactionSimulationError,
  TransactionTooLargeError,
} from "./transactions";

export type PasskeyAction = "set_up" | "replace" | "cancel";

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
 * The relay's answers that say nothing changed: it refused before it sent
 * anything (app/lib/server/relay-handler.ts, pull-key-relay.ts; also while
 * another change of the member's is on its way, `change_pending`, and for
 * Bench's approval of a first key or a replacement, `missing_approval`,
 * `bad_approval`, `approval_expired` and `approval_unavailable`), its RPC
 * didn't answer the simulation (`simulation_unavailable`), or the change
 * landed and the program refused it (`failed_on_chain`). Any other answer
 * at that stage, and no answer at all, leaves open whether the change was
 * sent and may still land: `send_failed` (sending failed, it may have
 * reached the network) and `not_confirmed` (it was sent, and its
 * confirmation didn't come in time).
 */
const REFUSED_BEFORE_SENDING: ReadonlySet<string> = new Set([
  "bad_request",
  "forbidden",
  "signed_out",
  "not_in_network",
  "not_set_up",
  "unknown_member",
  "bad_transaction",
  "wrong_wallet",
  "rate_limited",
  "change_pending",
  "missing_approval",
  "bad_approval",
  "approval_expired",
  "approval_unavailable",
  // A passkey approval that would run out before a block takes the change
  // (the second review's H-15).
  "passkey_approval_expired",
  "simulation_failed",
  "simulation_unavailable",
  // Bench's payer budget for the day (the verification round's N-07).
  "over_budget",
  "failed_on_chain",
]);
/**
 * Of those, and of Bench's refusals to approve a key, the ones another try
 * may get past: nothing was changed, and a new try is built from a fresh
 * read, with a new approval of Bench's.
 */
const PASSING_REFUSALS: ReadonlySet<string> = new Set([
  "simulation_unavailable",
  "failed_on_chain",
  "approval_expired",
  "approval_unavailable",
  "passkey_approval_expired",
  "unavailable",
]);

/** The program's refusals a member can do something about, by the name its log gives them. */
const PROGRAM_REFUSALS: Readonly<Record<string, string>> = {
  WrongPasskeyChallenge:
    "Your passkeys changed since this page last read them, so the approval no longer fits.",
  ApprovalExpired: "The passkey's approval ran out before it could be used.",
  UnknownPasskey: "That passkey doesn't approve pulls for this wallet.",
  PullKeyAlreadyRegistered: "That passkey approves pulls already.",
  NoRecoveryPending: "No replacement is waiting.",
  PasskeyNotVerified:
    "The device didn't confirm that it was you, with a PIN, a fingerprint or a face.",
  ApprovalTooLong:
    "This device's clock is ahead of the network's, so the passkey's approval would last too long. Set the clock right, then try again.",
  // Bench's approval of a first key or a replacement (since 2026-11-26).
  MissingKeyApproval:
    "The change didn't carry Bench's approval of the passkey.",
  BadKeyApproval: "Bench's approval in the change isn't one for this change.",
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
/** The refusals of the program that another try, with a new approval, gets past. */
const PASSING_PROGRAM_REFUSALS: ReadonlySet<string> = new Set([
  "WrongPasskeyChallenge",
  "ApprovalExpired",
  "PasskeyNotVerified",
  "ApprovalTooLong",
  // A new try asks Bench for a new approval: in time, and with its key.
  "KeyApprovalExpired",
  "KeyApprovalTooLong",
  "WrongApprovalSigner",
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
  // Bench shown inside another site's frame: the program would refuse the
  // approval (step 10, part 6), so the page does first.
  [FRAMED_APPROVAL_REFUSAL]: FRAMED_APPROVAL_REFUSAL,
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
 * - `refused`: Bench said no before anything was sent, with its code: its
 *   relay, or its approval of a first key or a replacement (client.ts:
 *   KeyApprovalError), this page's check of that approval included
 *   (`wrong_approval`);
 * - `program`: the program would refuse the transaction (found while its
 *   budget was measured, or by Bench's relay): `name` is the program's own
 *   name for the reason, null if it gave none;
 * - `device`: the passkey prompt ended without an approval this page can
 *   use (closed, or signed with a passkey this wallet doesn't have);
 *   `sentence` is what to say, null for a reason this page doesn't know;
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
  "already_registered",
  "not_set_up",
  "no_replacement",
  "not_sign_in_passkey",
  // The chain's clock, as this browser's RPC answers it, is ahead of the
  // device's by more than the approvals allow (the verification round's N-20).
  "clock_behind",
  // Bench's payer as the program's settings name it couldn't be read, or
  // Bench's config names another (the second review's H-37).
  "settings_unread",
  "wrong_payer",
]);

/** What the device's answer was where it signed with a passkey this wallet doesn't have. */
const UNKNOWN_PASSKEY =
  "That passkey doesn't approve pulls for this wallet: pick the one you sign in with. A passkey saved in a browser's password manager is offered only in that browser and wherever that manager syncs, so yours may be in another browser.";

/** What a failure was, from the error and the stage it came in. */
export function passkeyFailureOf(error: unknown): PasskeyFailure {
  const stage = error instanceof PasskeyActionError ? error.stage : null;
  const cause = error instanceof PasskeyActionError ? error.cause : error;
  const code = cause instanceof PasskeyChangeError ? cause.code : null;
  // The device answered, with a passkey that isn't one of this wallet's.
  if (code === "unknown_passkey")
    return { kind: "device", sentence: UNKNOWN_PASSKEY };
  // Bench didn't approve the key, or its approval didn't hold up: while
  // preparing, before the wallet signed. An answer that can't be read is
  // Bench out of reach.
  if (cause instanceof KeyApprovalError)
    return cause.code === "request_failed"
      ? { kind: "unreachable" }
      : { kind: "refused", code: cause.code };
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
  // Only a simulation that ran and failed is the program's refusal; a
  // measuring that got no answer says nothing about the change.
  if (cause instanceof TransactionSimulationError)
    return cause.simulated
      ? { kind: "program", name: programRefusalIn(cause.logs) }
      : { kind: "unreachable" };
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

/** Why Bench approves no other passkey for a first key or a replacement, in the words a member reads. */
const SIGN_IN_PASSKEYS_ONLY =
  "Bench approves only your sign-in passkey for pulls.";

function ownText(code: string): string {
  switch (code) {
    case "already_set_up":
      // A first key's own messages in the user's words (2026-12-02); the ones a replacement shares keep the words of pulls.
      return "Your passkey is fully set up already.";
    case "already_registered":
      return "That passkey approves pulls already.";
    case "not_set_up":
      return "No passkey is set up for pulls yet.";
    case "clock_behind":
      return "This device's clock is behind the network's, so the passkey's approval would run out before the change lands. Set the clock to the right time, then try again.";
    case "no_replacement":
      return "No replacement is waiting.";
    case "not_sign_in_passkey":
      return SIGN_IN_PASSKEYS_ONLY;
    case "settings_unread":
      return "Bench's settings can't be read from the chain right now, so the change can't be checked. Try again in a moment.";
    case "wrong_payer":
      return "Bench's page names another payer than Bench's settings on the chain, so nothing was signed.";
    default:
      return "That passkey doesn't approve pulls for this wallet.";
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
    case "change_pending":
      return "Another change of your passkeys is on its way. Look at your passkeys on this page once it has landed.";
    case "not_set_up":
      return "Finish signing up first: accept the terms and confirm your email address.";
    case "simulation_unavailable":
      return "The network didn't answer, so the change wasn't sent.";
    case "over_budget":
      return "Bench has paid for as many passkey changes as it can today, so nothing was sent. Try again tomorrow.";
    case "failed_on_chain":
      return "The network refused the change when it arrived.";
    // Bench's approval of the key (POST /api/pull-keys/approval), and the
    // relay's check of it.
    case "not_sign_in_passkey":
      return SIGN_IN_PASSKEYS_ONLY;
    // A first key only for an owner (the verification round's N-07), and a
    // replacement only where Bench can mail it to a confirmed address (N-22,
    // kept by the re-check round's 01-5).
    case "no_token":
      return "Your passkey can be fully set up once you have a token on Bench.";
    case "no_address":
      return "Bench mails every replacement to your confirmed email address, and you have none yet: confirm one in Settings first.";
    // A replacement for a wallet with no pull key (the follow-up round's
    // 01-7), or by the key it registers already (the re-check round's
    // 01-1): refused before any mail goes out.
    case "no_pull_key":
      return "No passkey approves pulls for your wallet yet, so there is none to replace.";
    case "already_registered":
      return "That passkey approves pulls for your wallet already, so there is nothing to replace.";
    case "unavailable":
      return "Bench can't approve passkeys for pulls right now. Try again later.";
    case "wrong_approval":
      return "Bench's approval didn't fit this passkey, so your wallet signed nothing.";
    case "missing_approval":
      return "The change didn't carry Bench's approval of the passkey.";
    case "bad_approval":
      return "Bench's approval in the change didn't fit this passkey.";
    case "approval_expired":
      return "Bench's approval of the passkey ran out before the change was sent. Try again.";
    case "approval_unavailable":
      return "Bench couldn't check its approval of the passkey right now. Try again in a minute.";
    // The relay's margin before an approval runs out (H-15).
    case "passkey_approval_expired":
      return "The passkey's approval would run out before the change could land. Approve it again.";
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
        "The network refused this change before it was sent."
      } ${NOTHING}`;
    case "device":
      return `${failure.sentence ?? "The passkey's answer couldn't be used."} ${NOTHING}`;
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
 *   would start it again.
 * - Not after a refusal that another try can't get past.
 * - After a closed prompt, a passkey that isn't this wallet's, a wallet
 *   that didn't sign, a network that couldn't be reached, an approval that
 *   no longer fitted, and a refusal that changed nothing and may pass on a
 *   fresh read: yes.
 */
export function passkeyMayBeRetried(error: unknown): boolean {
  const failure = passkeyFailureOf(error);
  switch (failure.kind) {
    case "maybe_sent":
    case "own":
      return false;
    case "refused":
      return PASSING_REFUSALS.has(failure.code);
    case "program":
      // A refusal the program didn't name (the network's own, such as a
      // blockhash that ran out): nothing was sent, so another try may pass.
      return (
        failure.name === null || PASSING_PROGRAM_REFUSALS.has(failure.name)
      );
    case "device":
    case "too_large":
    case "not_signed":
    case "unreachable":
      return true;
  }
}
