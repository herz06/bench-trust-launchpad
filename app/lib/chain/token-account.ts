/**
 * An SPL token account as the trade box and the portfolio read it: whose it
 * is, what it holds, and the two permissions its holder can leave on it for
 * someone else (the second review's H-04, 2026-11-27). Shared by the
 * server and the browser: no server-only code.
 *
 * - **A delegate** (the Token program's `Approve`) can move tokens out of
 *   the account without the holder's signature, up to the amount approved.
 *   A copied signing session can set one, and it outlives the session. The
 *   holder takes it back with one `Revoke`.
 * - **A close authority** (`SetAuthority`, CloseAccount) can close the
 *   account: an account of a token once it is empty, taking its rent; a
 *   wrapped-SOL account at any time, taking all of it. Once one is set, only
 *   it can change it: the holder can't take it back.
 *
 * Bench's program pays a trusted sale's tokens only into an account with
 * neither, held by the depositor; otherwise the tokens wait for it
 * (ticket-seal.ts).
 */
import { getAddressDecoder, type Address } from "@solana/kit";

/** An SPL token account's size: the classic Token program's, with no extensions. */
export const TOKEN_ACCOUNT_SIZE = 165;

/** Where a token account keeps each field (the Token program's `Account`). */
const MINT_AT = 0;
const OWNER_AT = 32;
const AMOUNT_AT = 64;
const DELEGATE_AT = 72;
const STATE_AT = 108;
const IS_NATIVE_AT = 109;
const DELEGATED_AMOUNT_AT = 121;
const CLOSE_AUTHORITY_AT = 129;

/** A token account's state byte: 1 initialized, 2 frozen (0 is never initialized). */
export const TOKEN_ACCOUNT_INITIALIZED = 1;
export const TOKEN_ACCOUNT_FROZEN = 2;

/** A token account, field by field. */
export type TokenAccount = {
  mint: Address;
  /** Who holds it: the wallet that signs for it. */
  owner: Address;
  /** Its tokens, in base units. */
  amount: bigint;
  /** Who may move tokens out of it besides the holder; null for nobody. */
  delegate: Address | null;
  /** How many the delegate may still move. */
  delegatedAmount: bigint;
  /** 1 initialized, 2 frozen. */
  state: number;
  /** It holds wrapped SOL: its lamports above the rent are its tokens. */
  isNative: boolean;
  /** Who may close it besides the holder, in the holder's place; null for nobody. */
  closeAuthority: Address | null;
};

/**
 * A `COption` tag as the Token program writes one: 0 for none, 1 for some,
 * as a little-endian u32. The program refuses any other, and so does this.
 */
function optionTag(data: Uint8Array, at: number): 0 | 1 | null {
  const tag =
    data[at] |
    (data[at + 1] << 8) |
    (data[at + 2] << 16) |
    (data[at + 3] << 24);
  return tag === 0 || tag === 1 ? tag : null;
}

/** A little-endian u64 at `at`. */
function u64(data: Uint8Array, at: number): bigint {
  return new DataView(
    data.buffer,
    data.byteOffset,
    data.byteLength
  ).getBigUint64(at, true);
}

/**
 * `data` as a token account of the classic Token program, or null if it
 * isn't one: not a token account's size, never initialized, or with an
 * option tag the program wouldn't read. Whose program the account is, the
 * caller checks.
 */
export function decodeTokenAccount(data: Uint8Array): TokenAccount | null {
  if (data.length !== TOKEN_ACCOUNT_SIZE) return null;
  const state = data[STATE_AT];
  if (state !== TOKEN_ACCOUNT_INITIALIZED && state !== TOKEN_ACCOUNT_FROZEN)
    return null;
  const delegate = optionTag(data, DELEGATE_AT);
  const native = optionTag(data, IS_NATIVE_AT);
  const close = optionTag(data, CLOSE_AUTHORITY_AT);
  if (delegate === null || native === null || close === null) return null;
  const key = getAddressDecoder();
  return {
    mint: key.decode(data, MINT_AT),
    owner: key.decode(data, OWNER_AT),
    amount: u64(data, AMOUNT_AT),
    delegate: delegate === 1 ? key.decode(data, DELEGATE_AT + 4) : null,
    delegatedAmount: u64(data, DELEGATED_AMOUNT_AT),
    state,
    isNative: native === 1,
    closeAuthority:
      close === 1 ? key.decode(data, CLOSE_AUTHORITY_AT + 4) : null,
  };
}

/**
 * What stands on one of a member's accounts that Bench pays into or trades
 * from, as the page can see it.
 */
export type AccountStanding = {
  /** Someone the holder let move tokens out of it: the holder can take that back (Revoke). */
  delegate: Address | null;
  /** Someone who can close it: only they can take that back. */
  closeAuthority: Address | null;
  /** The account is there, of the mint, and held by another wallet: Bench pays nothing into it. */
  handedAway: boolean;
};

/** Nothing stands on the account, or there is no account. */
export const CLEAR_STANDING: AccountStanding = Object.freeze({
  delegate: null,
  closeAuthority: null,
  handedAway: false,
});

/**
 * What stands on the account at a member's associated address for `mint`,
 * from what lives there (null where nothing does). An account that isn't a
 * token account of the mint at all says nothing either way: nothing
 * stands on it that the page can name.
 */
export function standingOf(
  account: { owner: Address; data: Uint8Array } | null,
  expected: { mint: Address; wallet: Address; tokenProgram: Address }
): AccountStanding {
  if (!account || account.owner !== expected.tokenProgram)
    return CLEAR_STANDING;
  const read = decodeTokenAccount(account.data);
  if (!read || read.mint !== expected.mint) return CLEAR_STANDING;
  if (read.owner !== expected.wallet)
    return { delegate: null, closeAuthority: null, handedAway: true };
  return {
    delegate: read.delegate,
    closeAuthority: read.closeAuthority,
    handedAway: false,
  };
}

/** Whether anything stands on the account that keeps Bench from paying into it. */
export function standsInTheWay(standing: AccountStanding): boolean {
  return (
    standing.delegate !== null ||
    standing.closeAuthority !== null ||
    standing.handedAway
  );
}
