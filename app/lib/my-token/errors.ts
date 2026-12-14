/**
 * What My Token's pop-up tells the owner when a close, a fee claim or a
 * pull didn't go through, in plain words, and whether it may offer to try
 * again (app/components/site/profile-view.tsx). Never an error's own text:
 * a node's, a browser's or a device's words can hold anything.
 *
 * Each action runs in three stages, as the transaction pop-up shows them:
 * "preparing" (Bench prepares the close or the claim and the browser checks
 * it; for a pull, the passkey and the transaction, built in the browser),
 * "signing" (the owner's wallet) and "confirming" (Bench's relay). What a
 * failure means follows from the stage it came in:
 * - while preparing or signing, nothing was sent;
 * - at the relay, Bench either refused before sending, which its codes say,
 *   the transaction landed and the program refused it (nothing moved), it
 *   ran out before a block took it (a close or a pull: nothing moved), or it
 *   may have been sent and may still land. That last is never offered
 *   again: a second close, claim or pull beside it isn't what was asked.
 *
 * A pull's relay answers how it ended (app/lib/pull/client.ts: PullOutcome);
 * the page turns every end but "landed" into a `PullEndedError`, so the
 * pop-up says it here too.
 */
import { FRAMED_APPROVAL_REFUSAL } from "../pull-keys/encoding";
import type { PullOutcome } from "../pull/client";
import {
  CLAIMS_PAUSED_TEXT,
  PULL_PAUSED_ONLY_TEXT,
  RETIRED_TOKEN_TEXT,
} from "./screen";

export type MyTokenAction = "close" | "claim" | "pull";
export type MyTokenStage = "preparing" | "signing" | "confirming";

/** An action that failed, with the stage it had reached. */
export class MyTokenActionError extends Error {
  constructor(
    readonly action: MyTokenAction,
    /** The stage that was under way; null if none had begun. */
    readonly stage: MyTokenStage | null,
    readonly cause: unknown
  ) {
    super(`The ${action} failed${stage ? ` while ${stage}` : ""}`);
    this.name = "MyTokenActionError";
  }
}

/** A pull that the relay answered, and that didn't land. */
export class PullEndedError extends Error {
  constructor(readonly outcome: Exclude<PullOutcome, { status: "landed" }>) {
    super(`The pull ended ${outcome.status}`);
    this.name = "PullEndedError";
  }
}

/**
 * Runs an action: `act` is given what to pass to the client as `onStage`.
 * A failure comes out as a `MyTokenActionError` that says how far it got.
 */
export async function runMyTokenAction<T>(
  action: MyTokenAction,
  act: (onStage: (stage: MyTokenStage) => void) => Promise<T>,
  reached?: (stage: MyTokenStage) => void
): Promise<T> {
  let stage: MyTokenStage | null = null;
  try {
    return await act((next) => {
      stage = next;
      reached?.(next);
    });
  } catch (cause) {
    throw new MyTokenActionError(action, stage, cause);
  }
}

/** The code of an error the clients throw (CloseSaleRequestError, ClaimFeesRequestError, PullRequestError); null for anything else. */
function codeOf(cause: unknown): string | null {
  const code = (cause as { code?: unknown } | null)?.code;
  const name = (cause as { name?: unknown } | null)?.name;
  return typeof code === "string" &&
    (name === "CloseSaleRequestError" ||
      name === "ClaimFeesRequestError" ||
      name === "PullRequestError")
    ? code
    : null;
}

/**
 * How a failed action ended:
 * - `refused`: nothing was sent: Bench refused, or the browser refused what
 *   Bench prepared; `code` says why;
 * - `device`: the passkey prompt ended without an approval this page can
 *   use (a pull only); `sentence` is what to say;
 * - `not_signed`: the owner's wallet didn't sign;
 * - `unreachable`: Bench or the network couldn't be asked, before anything
 *   was signed;
 * - `landed_refused`: it landed, and the program refused it: nothing moved;
 * - `expired`: a pull, or a close, that no block took before its blockhash
 *   ran out: nothing happened (the close client prepares and sends a new
 *   close up to three times before it gives up: close-sale/client.ts);
 * - `maybe_sent`: it was handed to Bench's relay, and what became of it
 *   isn't known (for a close, `not_confirmed`: the client asked until its
 *   time was up).
 */
export type MyTokenFailure =
  | { kind: "refused"; code: string }
  | { kind: "device"; sentence: string }
  | { kind: "not_signed" }
  | { kind: "unreachable" }
  | { kind: "landed_refused" }
  | { kind: "expired" }
  | { kind: "maybe_sent" };

/** At the relay, the answers that say nothing was sent, by action. */
const REFUSED_AT_RELAY: Record<MyTokenAction, ReadonlySet<string>> = {
  close: new Set([
    "forbidden",
    "bad_request",
    "signed_out",
    "not_in_network",
    "not_set_up",
    "unavailable",
    "rate_limited",
    "closes_paused",
    "all_closes_paused",
    "no_wallet",
    "no_token",
    "launches_not_open",
    "sale_not_open",
    "reopened",
    "empty_sale",
    "no_pull_key",
    "payer_low",
    "bad_transaction",
    "not_own_wallet",
    "simulation_failed",
  ]),
  claim: new Set([
    "forbidden",
    "bad_request",
    "signed_out",
    "not_in_network",
    "unavailable",
    "rate_limited",
    "claim_pending",
    "no_wallet",
    "no_token",
    "not_live",
    "owner_not_wallet",
    "nothing_to_claim",
    "owner_below_rent",
    "below_minimum",
    "claims_ended",
    "claims_paused",
    "retired",
    "payer_low",
    "over_budget",
    "bad_transaction",
    "not_own_wallet",
    "simulation_failed",
  ]),
  pull: new Set([
    "forbidden",
    "bad_request",
    "signed_out",
    "not_in_network",
    "unavailable",
    "rate_limited",
    "no_wallet",
    "no_token",
    "not_live",
    "retired",
    "bad_transaction",
    "not_own_wallet",
    "simulation_failed",
    "pool_paused",
    "payer_changed",
    "not_sent",
  ]),
};

/** At the relay, the answers that say it landed and the program refused it. */
const LANDED_REFUSED: ReadonlySet<string> = new Set([
  "close_failed",
  "claim_failed",
]);

/**
 * The device's refusals as webauthn.ts words them, in this page's words,
 * and the browser's own refusal of an approval made while Bench was shown
 * inside another site (pull-keys/encoding.ts: clientDataFormat), a fixed
 * sentence of this repo's own.
 */
const DEVICE_REFUSALS: Readonly<Record<string, string>> = {
  "The passkey prompt was cancelled or timed out":
    "The passkey prompt was closed or ran out of time.",
  "Passkeys don't work on this address (check the origin)":
    "Passkeys don't work on this address.",
  "This browser doesn't support passkeys":
    "This browser doesn't support passkeys.",
  [FRAMED_APPROVAL_REFUSAL]: FRAMED_APPROVAL_REFUSAL,
};

/** What a failure was, from the error and the stage it came in. */
export function myTokenFailureOf(error: unknown): MyTokenFailure {
  const action = error instanceof MyTokenActionError ? error.action : null;
  const stage = error instanceof MyTokenActionError ? error.stage : null;
  const cause = error instanceof MyTokenActionError ? error.cause : error;
  if (cause instanceof PullEndedError) {
    switch (cause.outcome.status) {
      case "failed":
        return { kind: "landed_refused" };
      case "expired":
        return { kind: "expired" };
      case "unknown":
        return { kind: "maybe_sent" };
    }
  }
  const code = codeOf(cause);
  // Stopped before the relay: what it was built from had run out.
  if (code === "too_slow") return { kind: "refused", code };
  if (action === "close") {
    // Each close it sent ran out unlanded: it can never land.
    if (code === "expired") return { kind: "expired" };
    // Its time was up while Bench's answers still left the close open.
    if (code === "not_confirmed") return { kind: "maybe_sent" };
  }
  if (stage === "confirming") {
    if (code !== null && LANDED_REFUSED.has(code))
      return { kind: "landed_refused" };
    if (code !== null && action && REFUSED_AT_RELAY[action].has(code))
      return { kind: "refused", code };
    return { kind: "maybe_sent" };
  }
  if (stage === "signing") return { kind: "not_signed" };
  // Before any stage, or while preparing: nothing was signed or sent.
  if (code === "unknown_passkey")
    return {
      kind: "device",
      sentence:
        "That passkey isn't yours: use your own. A passkey saved in a browser's password manager is offered only in that browser and wherever that manager syncs, so yours may be in another browser.",
    };
  if (code === "request_failed") return { kind: "unreachable" };
  if (code !== null) return { kind: "refused", code };
  const said = cause instanceof Error ? cause.message : "";
  if (Object.hasOwn(DEVICE_REFUSALS, said))
    return { kind: "device", sentence: DEVICE_REFUSALS[said] };
  if (action === "pull" && stage === "preparing")
    return {
      kind: "device",
      sentence: "The passkey's answer couldn't be used.",
    };
  return { kind: "unreachable" };
}

const NOTHING: Record<MyTokenAction, string> = {
  close: "Nothing was sent.",
  claim: "Nothing was claimed.",
  pull: "Nothing was pulled.",
};

/** Bench's refusals, by action, in plain words. */
function refusalText(action: MyTokenAction, code: string): string {
  switch (code) {
    case "signed_out":
      return "You aren't signed in any more. Sign in with X again.";
    case "not_in_network":
      return "Only network members have a token: you need an invitation first.";
    case "not_set_up":
      return "Finish signing up first: accept the terms and confirm your email address.";
    case "rate_limited":
      return "Too many requests. Try again in a few minutes.";
    case "no_wallet":
      return "Your wallet can't be read right now.";
    case "no_token":
      return "You have no token yet: it opens with your first connection.";
    case "unavailable":
      return "This isn't available right now. Try again in a moment.";
    case "wrong_transaction":
      return action === "close"
        ? "Bench prepared a transaction that isn't the close of your sale, so it wasn't signed."
        : "Bench prepared a transaction that isn't the claim of your fees, so it wasn't signed.";
    case "settings_unread":
      // Not offered again from the pop-up: the page reads the settings again
      // within 20 seconds, and Close then asks with what it read.
      return action === "close"
        ? "Bench's settings couldn't be read from the network, so a close couldn't be checked. Try again in a moment."
        : action === "claim"
          ? "Bench's settings couldn't be read from the network, so the claim couldn't be checked. Try again in a moment."
          : "Bench's settings couldn't be read from the network, so the pull couldn't be checked. Try again in a moment.";
    case "wrong_payer":
      // The browser pins every payer to Global.bench_payer (the second
      // review's H-37): a prepare that names another wasn't signed.
      return "Bench prepared a transaction paid by an account that isn't Bench's payer, so it wasn't signed.";
    case "bad_transaction":
      return "The transaction couldn't be read, so it wasn't signed.";
    case "not_own_wallet":
      return "Only your own wallet can do this.";
    case "simulation_failed":
      return "The network refused this before it was sent.";
    // The close.
    // Too many of the owner's closes landed and were refused within a day
    // (close-sale-runtime.ts: closeSaleRefusals): none is prepared or sent.
    case "closes_paused":
      return "Several of your closes landed and were refused, so Bench has paused closing your sale for up to a day. Try again tomorrow.";
    // Closing is paused for everyone (close-sale/paused.ts): the page's own
    // sentence, less its last words, which the ending says here.
    case "all_closes_paused":
      return "Closing is paused for a few days while Bench updates for a change at Meteora. Your sale stays open.";
    case "launches_not_open":
      return "Bench hasn't opened launches yet.";
    case "sale_not_open":
      return "Your Trusted Sale is closed already: the token is launching.";
    case "reopened":
      return "Your sale opened again less than a day ago: depositors get that day to take their SOL back, and you can close it once it is over.";
    case "empty_sale":
      return "Nothing is committed in your Trusted Sale yet.";
    case "no_pull_key":
      return "Activate your passkey in Settings first: a sale can't be closed without it.";
    case "payer_low":
      return action === "close"
        ? "Bench can't pay for launches right now. Try again later."
        : "Bench can't pay for claims right now. Try again later.";
    // Bench's payer has paid for as many claims as its budget allows today
    // (the verification round's N-07).
    case "over_budget":
      return "Bench has paid for as many claims as it can today. Your fees stay where they are: claim them tomorrow.";
    // The claim.
    case "claim_pending":
      return "Your last claim is still on its way.";
    case "not_live":
      return action === "pull"
        ? "Your token isn't live: there is nothing to pull."
        : "Your token isn't live yet: there are no fees.";
    case "owner_not_wallet":
      return "Your wallet can't receive SOL from Bench any more, so your fees stay where they are.";
    case "nothing_to_claim":
      return "No fees to claim right now.";
    case "owner_below_rent":
      return "A claim would leave your wallet below the minimum the network asks a wallet to hold.";
    case "below_minimum":
      return "What is waiting is below the 0.00001 SOL a claim is made from.";
    case "claims_ended":
      return "Your pool was opened to everyone: fees can no longer be claimed.";
    // Meteora's switch over the whole of DLMM Pro has fee claims off.
    case "claims_paused":
      return CLAIMS_PAUSED_TEXT;
    // A token launched when Bench also launched on another AMM: the relays'
    // refusal, in My Token's own sentence for it.
    case "retired":
      return RETIRED_TOKEN_TEXT;
    // The pull.
    case "not_sent":
      return "Bench couldn't hand the pull over, so nothing happened. Press Pull again.";
    case "too_slow":
      return "The pull took longer to approve than what it is built from lasts, so it was stopped before it reached Bench. Press Pull again.";
    case "clock_behind":
      return "This device's clock is behind the network's, so the passkey's approval would run out before the pull lands. Set the clock to the right time, then press Pull again.";
    case "wallet_not_plain":
      return "Your wallet can't receive SOL from Bench any more, so a pull's SOL would stay in your token's vault.";
    case "wallet_short":
      return "Your wallet holds too little to pull: the pull's network fee is paid from it. Deposit some SOL first.";
    case "payer_changed":
      return "Bench's check found the pull would move SOL of Bench's own, so Bench didn't send it.";
    // Meteora switched off what a pull needs since the page read the pool.
    case "pool_paused":
      return PULL_PAUSED_ONLY_TEXT;
    default:
      return "Bench couldn't take this.";
  }
}

/** What to tell the owner about an action that failed. */
export function myTokenErrorMessage(error: unknown): string {
  const action: MyTokenAction =
    error instanceof MyTokenActionError ? error.action : "close";
  const failure = myTokenFailureOf(error);
  switch (failure.kind) {
    case "refused":
      return `${refusalText(action, failure.code)} ${NOTHING[action]}`;
    case "device":
      return `${failure.sentence} ${NOTHING[action]}`;
    case "not_signed":
      return `Your wallet didn't sign. If you signed in a while ago, sign in with X again. ${NOTHING[action]}`;
    case "unreachable":
      return `Bench couldn't be reached. ${NOTHING[action]}`;
    case "landed_refused":
      return action === "close"
        ? "The close landed, and the program refused it: your sale is still open."
        : action === "claim"
          ? "The claim landed, and the program refused it: nothing was paid."
          : "The pull landed, and the program refused it: nothing was pulled.";
    case "expired":
      return action === "close"
        ? "The network didn't take your close, so nothing changed. Try again."
        : "No block took the pull before it ran out, so nothing happened. You can pull again.";
    case "maybe_sent":
      return action === "close"
        ? "Your close was handed to Bench, but whether it landed isn't known yet. It may still land in the next minute or two: reload the page then."
        : action === "claim"
          ? "The claim was handed to Bench, but its confirmation didn't come back. It may still land: look at what is left to claim before you claim again."
          : "The pull was handed to Bench, but whether it landed isn't known. Reload the page before you pull again.";
  }
}

/** Refusals another try may get past: nothing was sent, and the next try is prepared anew. */
const PASSING: ReadonlySet<string> = new Set([
  "unavailable",
  "not_sent",
  "payer_low",
]);

/**
 * Whether the pop-up may offer to try the same action again: never one
 * that may have landed or did land, not after a refusal that stands, and
 * never a pull: a pull is only ever started anew from the page, which reads
 * again what it is built from first.
 */
export function myTokenMayBeRetried(error: unknown): boolean {
  if (error instanceof MyTokenActionError && error.action === "pull")
    return false;
  const failure = myTokenFailureOf(error);
  switch (failure.kind) {
    case "maybe_sent":
    case "landed_refused":
      return false;
    case "refused":
      return PASSING.has(failure.code);
    case "device":
    case "not_signed":
    case "unreachable":
    case "expired":
      return true;
  }
}
