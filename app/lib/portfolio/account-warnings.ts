/**
 * What the pages say of the permissions others hold on a member's accounts
 * (the second review's H-04, 2026-11-27), and which accounts Revoke takes a
 * delegate back from (app/lib/trade/revoke.ts). Pure: the trade box
 * (trade-box.tsx) and My Portfolio (portfolio-section.tsx) draw it.
 *
 * - **A delegate** on an account of a Bench token, or on the member's
 *   associated wrapped-SOL account: someone may move tokens out of it.
 *   Revoke takes it back, in one signature.
 * - **A close authority** on an account of a Bench token: someone can close
 *   it once it is empty, and only they can take that back. What Bench's
 *   program pays waits for a clean account; the remedy is a new account of
 *   the member's (the next round: a claim into it).
 * - **An account handed to another wallet** (the trade box reads the
 *   member's associated account of its token directly): Bench pays nothing
 *   into it, for the same remedy.
 * - **A close authority on the wrapped-SOL account** changes nothing: no
 *   trade uses that account any more (app/lib/trade/instructions.ts). A
 *   short note, nothing to do.
 */
import type { Address } from "@solana/kit";
import { REVOKE_MOST_ACCOUNTS } from "../trade/revoke";
import type { TradeMember } from "../trade/chain";
import type { HeldPermission } from "./holdings";

/** What a page shows of a member's accounts: sentences, and what Revoke takes back. */
export type AccountWarnings = {
  /** Each a sentence or two, in the order shown. */
  lines: readonly string[];
  /** The accounts with a delegate that one Revoke takes back: none, or up to REVOKE_MOST_ACCOUNTS. */
  revoke: readonly Address[];
  /** Accounts with a delegate past those: a second Revoke takes them. */
  more: number;
};

/** Nothing to show. */
export const NO_WARNINGS: AccountWarnings = Object.freeze({
  lines: [],
  revoke: [],
  more: 0,
});

/** What the remedy for an account Bench can't pay into is: a new one (the next round). */
export const NEW_ACCOUNT_TEXT =
  "Your tokens will go to a new account of yours.";

/** The short note on a wrapped-SOL account with someone else's close authority. */
export const WSOL_CLOSE_AUTHORITY_TEXT =
  "Someone else can close your wrapped-SOL account. Bench's trades don't use it.";

/** "A", "A and B", "A, B and C". */
function listed(names: readonly string[]): string {
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** What one Revoke takes back of `delegated`, and how many are left for another. */
function revoking(delegated: readonly Address[]) {
  const revoke = [...new Set(delegated)].slice(0, REVOKE_MOST_ACCOUNTS);
  return { revoke, more: new Set(delegated).size - revoke.length };
}

/** The sentence of a delegate on the accounts `named`, with what Revoke does about it. */
function delegateLine(named: string, more: number): string {
  return `Someone else may move tokens out of ${named}. Revoke takes that back, for the network fee.${more > 0 ? ` It takes back ${REVOKE_MOST_ACCOUNTS} accounts at a time.` : ""}`;
}

/**
 * What the trade box says of the member's two accounts it reads: their
 * account of the token being traded, and their wrapped-SOL account
 * (chain.ts: TradeMember). Nothing for a visitor.
 */
export function tradeBoxWarnings(member: TradeMember | null): AccountWarnings {
  if (!member) return NO_WARNINGS;
  const lines: string[] = [];
  const { tokenAccount, wsolAccount } = member;
  if (tokenAccount.handedAway)
    lines.push(
      `Your account of this token was handed to another wallet: Bench can't pay into it. ${NEW_ACCOUNT_TEXT}`
    );
  const delegated = [
    ...(tokenAccount.delegate ? ["your account of this token"] : []),
    ...(wsolAccount.delegate ? ["your wrapped-SOL account"] : []),
  ];
  const { revoke, more } = revoking(member.delegated);
  if (delegated.length > 0) lines.push(delegateLine(listed(delegated), more));
  if (tokenAccount.closeAuthority)
    lines.push(
      `Someone else can close your account of this token once it is empty, and only they can take that back. ${NEW_ACCOUNT_TEXT}`
    );
  if (wsolAccount.closeAuthority) lines.push(WSOL_CLOSE_AUTHORITY_TEXT);
  return { lines, revoke: delegated.length > 0 ? revoke : [], more };
}

/**
 * What My Portfolio says of the member's accounts (holdings.ts:
 * permissions): those of Bench's tokens, named by `labelOf` ("TT 12"; null
 * for a mint that isn't a Bench token's, whose accounts are left out), and
 * their associated wrapped-SOL account, `wsol`.
 */
export function portfolioWarnings(input: {
  permissions: readonly HeldPermission[];
  labelOf(mint: Address): string | null;
  wsol: Address;
}): AccountWarnings {
  const { permissions, labelOf, wsol } = input;
  const named = (accounts: readonly HeldPermission[]) => {
    const names: string[] = [];
    for (const { mint, account } of accounts) {
      const name =
        account === wsol ? "your wrapped-SOL account" : labelOf(mint);
      if (name && !names.includes(name)) names.push(name);
    }
    return names;
  };
  const ours = permissions.filter(
    ({ account, mint }) => account === wsol || labelOf(mint) !== null
  );
  const lines: string[] = [];
  const delegated = ours.filter(({ delegate }) => delegate !== null);
  const { revoke, more } = revoking(delegated.map(({ account }) => account));
  if (delegated.length > 0) {
    // The tokens' accounts first, by their tokens' names, then the
    // wrapped-SOL account.
    const ofTokens = delegated.filter(({ account }) => account !== wsol);
    const tokens = named(ofTokens);
    const ofThem = `your ${ofTokens.length === 1 ? "account" : "accounts"} of ${listed(tokens)}`;
    const wrapped = ofTokens.length < delegated.length;
    lines.push(
      delegateLine(
        tokens.length === 0
          ? "your wrapped-SOL account"
          : wrapped
            ? `${ofThem}, and your wrapped-SOL account`
            : ofThem,
        more
      )
    );
  }
  const closable = named(
    ours.filter(
      ({ closeAuthority, account }) =>
        closeAuthority !== null && account !== wsol
    )
  );
  if (closable.length > 0)
    lines.push(
      `Someone else can close your ${closable.length === 1 ? "account" : "accounts"} of ${listed(closable)} once ${closable.length === 1 ? "it is" : "they are"} empty, and only they can take that back. ${NEW_ACCOUNT_TEXT}`
    );
  if (
    ours.some(
      ({ account, closeAuthority }) => account === wsol && closeAuthority
    )
  )
    lines.push(WSOL_CLOSE_AUTHORITY_TEXT);
  return { lines, revoke, more };
}
