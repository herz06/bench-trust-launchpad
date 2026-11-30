/**
 * What a trusted sale's page tells a member when a deposit or a take-back
 * didn't go through, in plain words, and whether the pop-up may offer to
 * try it again. Never an error's own text.
 *
 * An action runs in three stages (client.ts): Bench prepares it, the
 * member's wallet signs it, and Bench's relay checks it again, sends it and
 * waits for its confirmation. What a failure means follows from the stage
 * it came in:
 * - while preparing, nothing was signed;
 * - while signing, nothing was handed to Bench;
 * - at the relay, Bench either refused it before sending it, which its
 *   codes say, or it may have been sent. Then it may still land, and a
 *   second deposit beside it would deposit twice.
 */
import { TrustedSaleRequestError, type TrustedSaleStage } from "./client";

export type SaleAction = "deposit" | "withdraw";

/** A deposit or a take-back that failed, with the stage it had reached. */
export class SaleActionError extends Error {
  constructor(
    readonly action: SaleAction,
    /** The stage that was under way; null if none had begun. */
    readonly stage: TrustedSaleStage | null,
    /** What failed. */
    readonly cause: unknown
  ) {
    super(`The ${action} failed${stage ? ` while ${stage}` : ""}`);
    this.name = "SaleActionError";
  }
}

/**
 * Runs a deposit or a take-back: `act` is given what to pass to client.ts
 * as `onStage`. A failure comes out as a `SaleActionError` that says how
 * far the action had got.
 */
export async function runSaleAction(
  action: SaleAction,
  act: (onStage: (stage: TrustedSaleStage) => void) => Promise<unknown>,
  reached?: (stage: TrustedSaleStage) => void
): Promise<void> {
  let stage: TrustedSaleStage | null = null;
  try {
    await act((next) => {
      stage = next;
      reached?.(next);
    });
  } catch (cause) {
    throw new SaleActionError(action, stage, cause);
  }
}

/**
 * The relay's answers that say nothing moved (app/lib/server/trusted-sale-
 * relay.ts, trusted-sale-handlers.ts): it refused before it sent anything,
 * or what it sent landed and the program refused it (`failed_on_chain`: a
 * transaction that fails changes nothing but its fee, which Bench pays).
 * Any other answer at that stage, and no answer at all, leaves open whether
 * the transaction was sent and may still land: `send_failed` (sending
 * failed: it may have reached the node) and `not_confirmed` (it was sent,
 * and its confirmation didn't come in time).
 */
const REFUSED_BEFORE_SENDING: ReadonlySet<string> = new Set([
  "relay_pending",
  "approval_unavailable",
  "approval_used",
  "simulation_unavailable",
  "failed_on_chain",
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
  "owner_barred",
  "own_token",
  "not_connected",
  "not_own_wallet",
  "below_minimum",
  "level_below_minimum",
  "bad_transaction",
  "no_ticket",
  "simulation_failed",
  "wallet_not_plain",
  "token_account_handed_away",
  "secret_published",
  "over_budget",
]);

/**
 * The refusals another try can get past. Any other stands until something
 * changes. Another try prepares the action anew, so a deposit whose approval
 * was used gets a new one.
 */
const PASSING: ReadonlySet<string> = new Set([
  "unavailable",
  "approval_unavailable",
  "settings_unread",
  "sale_unread",
  "send_failed",
  "simulation_failed",
  "simulation_unavailable",
  "request_failed",
  "approval_used",
]);

/**
 * How a failed action ended:
 * - `refused`: Bench said no before anything was sent, with its code
 *   (`request_failed` is client.ts's own, for an answer it couldn't read);
 * - `unreachable`: Bench couldn't be asked, and nothing was signed;
 * - `not_signed`: the member's wallet didn't sign;
 * - `unreadable`: what Bench prepared couldn't be read here, so it wasn't
 *   signed;
 * - `maybe_sent`: it was handed to the relay, and what became of it isn't
 *   known.
 */
export type SaleFailure =
  | { kind: "refused"; code: string }
  | { kind: "unreachable" }
  | { kind: "not_signed" }
  | { kind: "unreadable" }
  | { kind: "maybe_sent" };

/** What a failure was, from the error and the stage it came in. */
export function saleFailureOf(error: unknown): SaleFailure {
  const stage = error instanceof SaleActionError ? error.stage : null;
  const cause = error instanceof SaleActionError ? error.cause : error;
  const code = cause instanceof TrustedSaleRequestError ? cause.code : null;
  if (stage === "confirming")
    return code !== null && REFUSED_BEFORE_SENDING.has(code)
      ? { kind: "refused", code }
      : { kind: "maybe_sent" };
  if (stage === "signing")
    // client.ts reads what Bench prepared before it asks the wallet: that
    // is the one failure of its own at this stage.
    return code !== null ? { kind: "unreadable" } : { kind: "not_signed" };
  // While preparing a deposit the wallet signs the order's secret first
  // (seal.ts): it didn't, and nothing was asked of Bench.
  if (code === "not_signed") return { kind: "not_signed" };
  return code !== null ? { kind: "refused", code } : { kind: "unreachable" };
}

/** What Bench's refusal means for the member. */
function refusalText(action: SaleAction, code: string): string {
  const deposit = action === "deposit";
  switch (code) {
    case "signed_out":
      return "You aren't signed in any more. Sign in with X again.";
    case "not_onboarded":
      return "Finish signing up first.";
    case "terms_not_accepted":
      return "Bench's terms have changed since you accepted them. Reload the page to read and accept them, then try again.";
    case "no_wallet":
      return "Your wallet can't be read right now.";
    case "rate_limited":
      return "Too many requests. Try again in a few minutes.";
    case "not_a_bench_token":
      return "This token can't be found on the chain.";
    case "sale_not_open":
      return deposit
        ? "The owner has closed this Trusted Sale, and the token is launching: nothing can be deposited now."
        : "The owner has closed this Trusted Sale, and the token is launching: deposits can't be taken back now.";
    case "owner_unknown":
      return "Bench can't tell who owns this token, so nobody can deposit into its sale right now.";
    // The owner is barred (the verification round's N-26); take-backs stay open.
    case "owner_barred":
      return "This Trusted Sale takes no deposits for now. You can still take a deposit back.";
    case "own_token":
      return "You can't deposit into your own Trusted Sale.";
    case "not_connected":
      return "Only the owner's connections can deposit into this Trusted Sale.";
    case "not_own_wallet":
      return "Deposits and take-backs go only through your own wallet.";
    case "below_minimum":
      return "A deposit is at least 0.001 SOL.";
    case "level_below_minimum":
      return "A trust level is at least 0.001 SOL.";
    case "level_unconfirmed":
      return "Your trust level couldn't be confirmed. Set it again with Change level.";
    case "no_ticket":
      return "You have no deposit in this Trusted Sale.";
    // A take-back into a wallet that isn't a plain wallet any more, which
    // the program refuses (app/lib/chain/plain-wallet.ts). Bench names no
    // other wallet to pay instead (decided 2026-11-26).
    case "wallet_not_plain":
      return deposit
        ? "Your wallet can't receive SOL from Bench any more: it was changed into another kind of account."
        : "Your wallet can't receive SOL from Bench any more: it was changed into another kind of account. Your deposit stays in the sale, and Bench has no way yet to pay it to another wallet.";
    // The member's account of the token was handed to another wallet (the
    // second review's H-11: a deposit opens it, and can't open one that is
    // someone else's). Only its holder now can give it back or close it.
    case "token_account_handed_away":
      return "Your account of this token is held by another wallet now, so a deposit can't open it. Only that wallet can hand it back or close it.";
    // The sale opened again after a close that revealed this order: its
    // old secret is public, and the prepare refuses it (the verification
    // round's N03-X1).
    case "secret_published":
      return "This sale opened again since your last order. Reload the page, then set your level again.";
    // Bench's payer has paid for as many deposits as its budget allows
    // today (the verification round's N-07); take-backs are never held.
    case "over_budget":
      return "Bench has paid for as many deposits as it can today. Try again tomorrow; you can still take a deposit back.";
    case "relay_pending":
      return "Another deposit or take-back of yours is on its way. Look at your position on this page once it has landed.";
    case "approval_used":
      return "Bench's approval of this deposit was used already. Try again: the deposit is prepared with a new one.";
    case "simulation_failed":
      return deposit
        ? "The network would refuse this deposit, so it wasn't sent."
        : "The network would refuse this take-back, so it wasn't sent.";
    case "simulation_unavailable":
      return deposit
        ? "The network couldn't be asked to check this deposit, so it wasn't sent."
        : "The network couldn't be asked to check this take-back, so it wasn't sent.";
    case "failed_on_chain":
      return deposit
        ? "The network refused this deposit."
        : "The network refused this take-back.";
    case "wrong_transaction":
      return deposit
        ? "What Bench prepared isn't this deposit, so it wasn't signed."
        : "What Bench prepared isn't this take-back, so it wasn't signed.";
    case "unavailable":
      return "Deposits and take-backs aren't available right now.";
    case "approval_unavailable":
      return deposit
        ? "Deposits aren't available right now. You can still take a deposit back."
        : "Take-backs aren't available right now.";
    case "settings_unread":
      return deposit
        ? "Bench's settings can't be read from the chain right now, so this deposit can't be checked before you sign it."
        : "Bench's settings can't be read from the chain right now, so this take-back can't be checked before you sign it.";
    case "sale_unread":
      return "This sale can't be read from the chain right now, so your order can't be sealed yet.";
    case "request_failed":
      return "Bench's answer couldn't be read.";
    default:
      return deposit
        ? "Bench couldn't prepare this deposit."
        : "Bench couldn't prepare this take-back.";
  }
}

/** What to tell the member about a deposit or a take-back that failed. */
export function saleErrorMessage(action: SaleAction, error: unknown): string {
  const failure = saleFailureOf(error);
  const nothing =
    action === "deposit" ? "Nothing was deposited." : "Nothing was taken back.";
  switch (failure.kind) {
    case "refused":
      return `${refusalText(action, failure.code)} ${nothing}`;
    case "unreachable":
      return `Bench couldn't be reached. ${nothing}`;
    case "not_signed":
      return `Your wallet didn't sign. If you signed in a while ago, sign in with X again. ${nothing}`;
    case "unreadable":
      return `What Bench prepared couldn't be read here, so it wasn't signed. ${nothing}`;
    case "maybe_sent":
      return action === "deposit"
        ? "The deposit was handed to Bench, but its confirmation didn't come back. It may still land: look at your position on this page before you deposit again."
        : "The take-back was handed to Bench, but its confirmation didn't come back. It may still land: look at your position on this page before you take it back again.";
  }
}

/**
 * Whether the pop-up may offer to try the same action again.
 * - Not one that may have been sent: it may still land. A second deposit
 *   beside it would deposit twice; a second take-back would be refused for
 *   a deposit that is no longer there, and say that nothing was taken back.
 *   The page reads the member's position again instead, and what it shows
 *   is what is so.
 * - Not after a refusal that another try can't get past.
 */
export function saleMayBeRetried(_action: SaleAction, error: unknown): boolean {
  const failure = saleFailureOf(error);
  if (failure.kind === "maybe_sent") return false;
  if (failure.kind === "refused") return PASSING.has(failure.code);
  return true;
}
