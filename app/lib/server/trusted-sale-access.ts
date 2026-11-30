import "server-only";
import {
  getAddressDecoder,
  isAddress,
  type Address,
  type ReadonlyUint8Array,
} from "@solana/kit";
import {
  getTokenDecoder,
  getTokenSize,
  TOKEN_PROGRAM_ADDRESS,
} from "@solana-program/token";
import {
  BENCH_PROGRAM_ADDRESS,
  findTokenStatePda,
  findTokenVaultPda,
  getTicketDecoder,
  getTicketSize,
  getTokenStateSize,
  TICKET_DISCRIMINATOR,
  TOKEN_STATE_DISCRIMINATOR,
  type SalePhase,
  type Ticket,
} from "../../generated/bench";
import { isSealableLevel } from "../trusted-sale/seal";
import { findTicketAddress } from "../trusted-sale/ticket";
import { effectivePhase } from "./launch-chain";
import type { AccountReader } from "./token-chain";

/**
 * Who may deposit into a trusted sale: the backend's checks before it signs
 * an approval (docs/connections-and-approvals.md §5, in that order). The
 * program then enforces the approval itself; these checks decide whether
 * Bench issues one.
 *
 *   1. The requester is signed in, has finished onboarding, has a wallet,
 *      and has accepted Bench's terms as they stand now: the server asks
 *      for both steps of the sign-up, not only the pages (decided
 *      2026-11-12).
 *   2. The mint is a Bench token (its token state is our program's PDA), and
 *      its trusted sale is open. A close that lapsed (the token didn't launch
 *      within 7 days) counts as open again, as the program treats it for
 *      deposits and withdrawals.
 *   3. The owner is the member whose wallet_lookup_hash matches the owner
 *      wallet in the token state.
 *   4. The requester is not the owner.
 *   5. A `connections` row exists for the two of them.
 *   6. The buyer wallet is the requester's own wallet, decrypted on the server.
 *   7. The amount is at least the technical minimum deposit (0.001 SOL), or
 *      0 to seal anew an order that holds SOL already: a new trust level,
 *      nothing added (step 15). The member's ticket in this sale must then
 *      hold SOL, as the program requires. And the order's trust level, where
 *      a request names one, is No limit or at least 0.001 SOL: Bench seals no
 *      other (app/lib/trusted-sale/seal.ts, `isSealableLevel`).
 *
 * Approvals are rate-limited per member (`allow`), right after the member is
 * known and before any chain or database work: the terms are asked for
 * after it.
 *
 * Taking a deposit back asks for none of this (trusted-sale-relay.ts): Bench
 * never stands between a member and their money.
 *
 * Nothing here logs. A granted access holds the member's wallet and the
 * owner's: memory only, never logged, stored together or sent to another
 * member's browser (docs §4, Hidden wallets).
 */

/** The technical minimum per deposit: 0.001 SOL, so the presale swap always produces tokens. */
export const MIN_DEPOSIT_LAMPORTS = 1_000_000n;
const U64_MAX = 2n ** 64n - 1n;

const isU64 = (value: unknown): value is bigint =>
  typeof value === "bigint" && value >= 0n && value <= U64_MAX;

/** The signed-in member as the session reads them (a `users` row's fields). */
export type DepositRequester = {
  id: string;
  /** Set when the member finished onboarding (phase 1's flow). */
  onboardedAt: Date | null;
  walletCiphertext: string | null;
};

export type DepositAccessDependencies = {
  /** Reads the chain (token-chain.ts: createAccountReader on SOLANA_RPC_URL). */
  accounts: AccountReader;
  /** The member a wallet belongs to, through its keyed hash (wallets.ts). */
  memberIdForWallet(wallet: Address): Promise<string | null>;
  /**
   * Whether a member is barred (member-bar.ts: isMemberBarred): a barred
   * owner's sale takes no deposits, while take-backs, which don't pass this
   * gate, stay open (the verification round's N-26).
   */
  memberBarred(memberId: string): Promise<boolean>;
  /** Whether two members are connected (connections.ts). */
  areConnected(memberA: string, memberB: string): Promise<boolean>;
  /** Whether the member accepted Bench's terms as they stand now (onboarding.ts: hasAcceptedTerms with TERMS_VERSION). */
  acceptedTerms(memberId: string): Promise<boolean>;
  /** The member's own wallet, decrypted from their row (wallets.ts). */
  memberWallet(memberId: string): Promise<Address | null>;
  /** Rate limit per member (rate-limit.ts: allowTrustedSaleApproval). */
  allow?(memberId: string): boolean;
  programAddress?: Address;
  /** Unix seconds, for a close's 7-day lapse; tests inject. */
  now?: () => bigint;
};

export type DepositRefusalCode =
  /** The request's mint or amount can't be read. */
  | "bad_request"
  | "signed_out"
  | "not_onboarded"
  | "no_wallet"
  | "rate_limited"
  /** The member hasn't accepted the terms as they stand now. */
  | "terms_not_accepted"
  | "not_a_bench_token"
  | "sale_not_open"
  | "owner_unknown"
  /** The token's owner is barred: their sale takes no deposits for now. */
  | "owner_barred"
  | "own_token"
  | "not_connected"
  /** The request named a buyer wallet that isn't the member's own. */
  | "not_own_wallet"
  | "below_minimum"
  /** A deposit of 0 changes an order's level: the member has none in this sale. */
  | "no_ticket"
  /** The order's trust level is under 0.001 SOL, and isn't No limit. */
  | "level_below_minimum";

/** HTTP statuses for the routes. */
export const DEPOSIT_REFUSAL_STATUS: Record<DepositRefusalCode, number> = {
  bad_request: 400,
  signed_out: 401,
  not_onboarded: 403,
  no_wallet: 403,
  rate_limited: 429,
  terms_not_accepted: 403,
  not_a_bench_token: 404,
  sale_not_open: 409,
  owner_unknown: 404,
  owner_barred: 403,
  own_token: 403,
  not_connected: 403,
  not_own_wallet: 403,
  below_minimum: 400,
  no_ticket: 404,
  level_below_minimum: 400,
};

export type DepositRefusal = {
  ok: false;
  code: DepositRefusalCode;
  /** Names no wallet, member or token. */
  message: string;
};

/**
 * A Bench token's identity, read from its token state's fields. These sit at
 * fixed offsets (token_state.rs: owner at 8, mint at 40, number at 72, phase
 * at 76, the close's time at 100), so this reading holds as later steps add
 * fields and sale phases.
 */
export type BenchToken = {
  /** The token state's address (`["token_state", owner wallet]`). */
  address: Address;
  /** The owner's wallet. */
  owner: Address;
  mint: Address;
  number: number;
  /**
   * The sale phase's discriminant as the program treats it now: 0 is `Open`,
   * and a close that lapsed reads as 0 again. Any other phase, one this
   * client doesn't know included, stays what the token state stores.
   */
  phase: number;
};

/** `SalePhase::Open`: the trusted sale takes deposits and withdrawals. */
export const SALE_PHASE_OPEN = 0;

/** Where the token state keeps the time of the owner's close (an i64; 0 while the sale is open). */
const CLOSED_AT_OFFSET = 100;

export type DepositAccess = {
  ok: true;
  member: { id: string };
  /** The buyer: the member's own wallet, decrypted on the server. */
  wallet: Address;
  owner: { memberId: string; wallet: Address };
  token: BenchToken;
  lamports: bigint;
};

const refuse = (code: DepositRefusalCode, message: string): DepositRefusal => ({
  ok: false,
  code,
  message,
});

const startsWith = (data: ReadonlyUint8Array, prefix: ReadonlyUint8Array) =>
  data.length >= prefix.length && prefix.every((byte, i) => data[i] === byte);

/** The ticket at `address`, if it is our program's ticket account; else null. */
export async function readTicket(
  accounts: AccountReader,
  address: Address,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<Ticket | null> {
  const account = await accounts.getAccount(address);
  if (
    !account ||
    account.owner !== programAddress ||
    account.data.length !== getTicketSize() ||
    !startsWith(account.data, TICKET_DISCRIMINATOR)
  )
    return null;
  return getTicketDecoder().decode(account.data);
}

/**
 * The token state of a Bench token, found from its mint without scanning:
 * the token's vault `["token_vault", mint]` is held by its token state, so
 * the vault names it; the token state must then be our program's account,
 * at the PDA of the owner it names, for this mint. Null if the mint isn't a
 * Bench token.
 *
 * Its phase is the one in force at `now` (Unix seconds; this machine's clock
 * by default): a sale whose close is 7 days old is open again, with no
 * transaction of its own (`effectivePhase`).
 */
export async function findBenchToken(
  accounts: AccountReader,
  mint: Address,
  programAddress: Address = BENCH_PROGRAM_ADDRESS,
  now: bigint = BigInt(Math.floor(Date.now() / 1000))
): Promise<BenchToken | null> {
  const [vaultAddress] = await findTokenVaultPda({ mint }, { programAddress });
  const vault = await accounts.getAccount(vaultAddress);
  if (
    !vault ||
    vault.owner !== TOKEN_PROGRAM_ADDRESS ||
    vault.data.length !== getTokenSize()
  )
    return null;
  const vaultData = getTokenDecoder().decode(vault.data);
  if (vaultData.mint !== mint) return null;
  const address = vaultData.owner;
  const account = await accounts.getAccount(address);
  if (
    !account ||
    account.owner !== programAddress ||
    account.data.length !== getTokenStateSize() ||
    !TOKEN_STATE_DISCRIMINATOR.every((byte, i) => account.data[i] === byte)
  )
    return null;
  const data = Uint8Array.from(account.data);
  const decoder = getAddressDecoder();
  const owner = decoder.decode(data.subarray(8, 40));
  if (decoder.decode(data.subarray(40, 72)) !== mint) return null;
  const [expected] = await findTokenStatePda({ owner }, { programAddress });
  if (expected !== address) return null;
  const view = new DataView(data.buffer);
  return {
    address,
    owner,
    mint,
    number: view.getUint32(72, true),
    // The stored byte, except for a close that lapsed.
    phase: effectivePhase(
      {
        phase: data[76] as SalePhase,
        closedAt: view.getBigInt64(CLOSED_AT_OFFSET, true),
      },
      now
    ),
  };
}

/**
 * Runs the approval checks (see above) for `member` depositing `lamports`
 * into `mint`'s trusted sale, with the order's trust level `level` (in
 * lamports, `NO_LIMIT` for none) where the request names one: prepare does,
 * the relay checks the approval's seal against what Bench stored instead.
 * `wallet`, when a request names one, must be the member's own. Database and
 * RPC errors throw: they aren't a refusal.
 */
export async function checkDepositAccess(
  request: {
    member: DepositRequester | null;
    mint: string;
    lamports: bigint;
    level?: bigint;
    wallet?: string;
  },
  deps: DepositAccessDependencies
): Promise<DepositAccess | DepositRefusal> {
  const { member, mint, lamports, level } = request;
  if (!isAddress(mint)) return refuse("bad_request", "Not a token address");
  if (!isU64(lamports))
    return refuse("bad_request", "Not an amount of lamports");
  if (level !== undefined && !isU64(level))
    return refuse("bad_request", "Not a trust level in lamports");

  // 1. Signed in, onboarded, with a wallet, and the terms accepted.
  if (!member) return refuse("signed_out", "Sign in first");
  if (!member.onboardedAt)
    return refuse("not_onboarded", "Finish onboarding first");
  if (!member.walletCiphertext)
    return refuse("no_wallet", "Your wallet is still being created");
  if (deps.allow && !deps.allow(member.id))
    return refuse(
      "rate_limited",
      "Too many deposit requests; try again in a few minutes"
    );
  if (!(await deps.acceptedTerms(member.id)))
    return refuse("terms_not_accepted", "Accept Bench's terms first");

  // 2. A Bench token, with its trusted sale open (a lapsed close is open again).
  const token = await findBenchToken(
    deps.accounts,
    mint,
    deps.programAddress,
    deps.now?.()
  );
  if (!token) return refuse("not_a_bench_token", "Not a Bench token");
  if (token.phase !== SALE_PHASE_OPEN)
    return refuse("sale_not_open", "This Trusted Sale isn't open");

  // 3. The owner, from the token state's wallet.
  const ownerId = await deps.memberIdForWallet(token.owner);
  if (!ownerId)
    return refuse("owner_unknown", "This token's owner isn't a member");
  if (await deps.memberBarred(ownerId))
    return refuse(
      "owner_barred",
      "This Trusted Sale takes no deposits for now"
    );

  // 4. Not the owner.
  if (ownerId === member.id)
    return refuse("own_token", "You can't deposit into your own Trusted Sale");

  // 5. Connected.
  if (!(await deps.areConnected(member.id, ownerId)))
    return refuse(
      "not_connected",
      "Only the owner's connections can enter this Trusted Sale"
    );

  // 6. The buyer wallet is the member's own, decrypted on the server.
  const wallet = await deps.memberWallet(member.id);
  if (!wallet) return refuse("no_wallet", "Your wallet can't be read");
  if (request.wallet !== undefined && request.wallet !== wallet)
    return refuse("not_own_wallet", "Deposits come only from your own wallet");

  // 7. The technical minimum, or 0 for a new level of an order that holds
  // SOL; and a level Bench seals.
  if (lamports === 0n) {
    const ticket = await readTicket(
      deps.accounts,
      await findTicketAddress(token.mint, wallet, deps.programAddress),
      deps.programAddress
    );
    if (
      !ticket ||
      ticket.amount === 0n ||
      ticket.depositor !== wallet ||
      ticket.mint !== token.mint
    )
      return refuse(
        "no_ticket",
        "You have no deposit in this Trusted Sale to change the level of"
      );
  } else if (lamports < MIN_DEPOSIT_LAMPORTS)
    return refuse("below_minimum", "The minimum deposit is 0.001 SOL");
  if (level !== undefined && !isSealableLevel(level))
    return refuse(
      "level_below_minimum",
      "A trust level is at least 0.001 SOL, or No limit"
    );

  return {
    ok: true,
    member: { id: member.id },
    wallet,
    owner: { memberId: ownerId, wallet: token.owner },
    token,
    lamports,
  };
}
