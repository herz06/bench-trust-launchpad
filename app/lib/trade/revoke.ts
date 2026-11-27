/**
 * What a member can put right on their own token accounts from the page,
 * in one signature of their wallet, in their own browser, the way a trade
 * is made (client.ts, send.ts: simulated first, signed, sent and followed;
 * the wallet pays the network fee): the second review's H-04, 2026-11-27.
 *
 * - **Revoke** takes back every delegate on the accounts named: someone a
 *   copied session let move tokens out of them, without the member's
 *   signature, for as long as the delegate stands. The Token program's
 *   `Revoke`, one for each account, all in one transaction (up to
 *   `REVOKE_MOST_ACCOUNTS`; a page with more revokes them that many at a
 *   time).
 * - **A close authority can't be taken back by the member:** only the one
 *   who holds it can change it. The remedy is a new account of the
 *   member's: what Bench's program pays waits, and can be claimed into any
 *   clean account they hold (`claim_tokens`). That is for the next round;
 *   the pages only say so (account-warnings.ts).
 * - **Opening an account:** the member's associated token account for a
 *   token whose trusted-sale tokens wait because there is none. The
 *   Associated Token program's idempotent creation, the rent paid by the
 *   wallet. Bench's settle job then pays the tokens into it.
 *
 * None of these is a System Program `AdvanceNonceAccount`, which is all
 * Bench's Turnkey session refuses to sign first
 * (docs/connections-and-approvals.md, signing-only sessions).
 *
 * No server-only code and no Node API: it runs in a browser.
 */
import {
  getCreateAssociatedTokenIdempotentInstruction,
  getRevokeInstruction,
} from "@solana-program/token";
import type {
  Address,
  Instruction,
  Signature,
  TransactionSigner,
} from "@solana/kit";
import { TOKEN_PROGRAM_ADDRESS } from "../launch-addresses";
import { findTraderAccounts } from "./instructions";
import {
  sendTrade,
  TradeSendError,
  type TradeNetwork,
  type TradeStage,
} from "./send";

/**
 * The most accounts one Revoke takes back: with 20, the transaction is 958
 * bytes (revoke.test.ts), within a legacy packet's 1,232 as well as a
 * version 1 transaction's 4,096, at a few thousand compute units each.
 */
export const REVOKE_MOST_ACCOUNTS = 20;

/**
 * The Token program's `Revoke` of each of `accounts`, signed by `owner`,
 * their holder: one instruction for each, in the order given. Throws for
 * none, for more than `REVOKE_MOST_ACCOUNTS`, and for an account named
 * twice.
 */
export function revokeInstructions(
  owner: TransactionSigner,
  accounts: readonly Address[]
): Instruction[] {
  checkRevoked(accounts);
  return accounts.map((source) => getRevokeInstruction({ source, owner }));
}

/** Throws for a list of accounts one Revoke doesn't take (`revokeInstructions`). */
function checkRevoked(accounts: readonly Address[]): void {
  if (accounts.length === 0) throw new RangeError("A revoke names an account");
  if (accounts.length > REVOKE_MOST_ACCOUNTS)
    throw new RangeError(
      `A revoke takes back at most ${REVOKE_MOST_ACCOUNTS} accounts`
    );
  if (new Set(accounts).size !== accounts.length)
    throw new RangeError("An account is named twice");
}

/** The idempotent creation of `owner`'s associated token account for `mint`, its rent paid by them. */
export async function openAccountInstruction(
  owner: TransactionSigner,
  mint: Address
): Promise<Instruction> {
  const { tokens } = await findTraderAccounts(owner.address, mint);
  return getCreateAssociatedTokenIdempotentInstruction({
    payer: owner,
    ata: tokens,
    owner: owner.address,
    mint,
    tokenProgram: TOKEN_PROGRAM_ADDRESS,
  });
}

/** What putting an account right is made with; tests replace each. */
export type AccountFixDeps = {
  network: TradeNetwork;
  /** Signs a wire transaction with the member's wallet (turnkey/client.ts: signWithTurnkey). */
  sign(wallet: Address, transaction: Uint8Array): Promise<Uint8Array>;
  /** Told where it stands, from its simulation on. */
  onStage?(stage: TradeStage): void;
  sleep?(ms: number): Promise<void>;
  now?(): number;
};

/**
 * Takes back every delegate on `accounts`, which `wallet` holds (see
 * above). Resolves with the transaction's signature once it is confirmed;
 * rejects with a `TradeSendError` (send.ts) otherwise, and with a
 * RangeError, before anything is built, for a list `revokeInstructions`
 * refuses.
 */
export async function revokeDelegates(
  deps: AccountFixDeps,
  request: { wallet: Address; accounts: readonly Address[] }
): Promise<Signature> {
  // Refused before anything is asked of the network.
  checkRevoked(request.accounts);
  return sendTrade(deps, {
    wallet: request.wallet,
    instructions: async (owner) => revokeInstructions(owner, request.accounts),
  });
}

/**
 * Opens `wallet`'s associated token account for `mint`, if it isn't there
 * (see above). Resolves and rejects as `revokeDelegates` does.
 */
export async function openTokenAccount(
  deps: AccountFixDeps,
  request: { wallet: Address; mint: Address }
): Promise<Signature> {
  return sendTrade(deps, {
    wallet: request.wallet,
    instructions: async (owner) => [
      await openAccountInstruction(owner, request.mint),
    ],
  });
}

/** The Token program's and the System Program's "not enough": both are their error 1. */
const NOT_ENOUGH = 1;

/**
 * What to tell the member about a revoke, or an opening of an account,
 * that didn't go through. Never an error's own text.
 */
export function accountFixErrorMessage(
  error: unknown,
  action: "revoke" | "open"
): string {
  const what = action === "revoke" ? "The revoke" : "Opening the account";
  if (!(error instanceof TradeSendError))
    return `${what} couldn't be made. Nothing was sent.`;
  const short =
    error.programError === NOT_ENOUGH
      ? "Your wallet doesn't hold enough for it."
      : null;
  switch (error.failure) {
    case "unchecked":
      return `The network couldn't be reached to check this, so it wasn't sent. Nothing was signed, and nothing was paid.`;
    case "refused":
      return `${short ?? "The network would refuse this, so it wasn't sent."} Nothing was signed, and nothing was paid.`;
    case "not_signed":
      return "Your wallet didn't sign. If you signed in a while ago, sign in with X again. Nothing was sent.";
    case "not_sent":
      return `${short ?? "The network didn't take it."} Nothing changed.`;
    case "failed":
      return `${short ?? `${what} was refused on the chain.`} Only the network fee was paid.`;
    case "expired":
      return `${what} didn't land in time and can't any more. Nothing changed.`;
    case "unknown":
      return `${what} was sent, but it couldn't be followed from here. Look again in a minute: it may still land.`;
  }
}
