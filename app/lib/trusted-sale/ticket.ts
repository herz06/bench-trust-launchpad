/**
 * A member's own deposit in a token's trusted sale, read by their own
 * browser from the chain (docs/docs-index.md, step 9: a member's own
 * figures are read by their own browser; Bench's server works nothing out
 * from a member's wallet).
 *
 * The program keeps each depositor's order in a ticket account at
 * `["ticket", mint, depositor]` (docs/creator-withdrawal-model.md, Presale
 * and launch 1): its lamports, and since step 15 the seal of its trust
 * level (seal.ts). A deposit adds to it and seals it anew, taking it back
 * empties it, and the launch pays it out.
 *
 *   findTicketAddress(mint, depositor)  → where the ticket lives
 *   ticketOf(account, expected)         → an order, or what waits after
 *                                         the payout: a refund, or tokens
 *   orderOf(account, expected)          → its lamports and its seal, null
 *                                         without an order
 *   depositOf(account, expected)        → the lamports it holds, 0 without one
 *   loadOwnPosition(reader, …)          → the wallet's SOL and the order,
 *                                         as they were at one moment,
 *                                         whether the chain keeps this mint
 *                                         under the token's number, and
 *                                         whether the member's token account
 *                                         of the mint is open
 *
 * The reader is a parameter, so tests pass their own. No server-only code:
 * the server's relay derives the same address from here
 * (app/lib/server/trusted-sale-relay.ts).
 */
import {
  getAddressEncoder,
  getProgramDerivedAddress,
  type Address,
} from "@solana/kit";
import { findAssociatedTokenPda } from "@solana-program/token";
import { TOKEN_PROGRAM_ADDRESS } from "../launch-addresses";
import {
  BENCH_PROGRAM_ADDRESS,
  findTokenNumberPda,
  getTicketDecoder,
  getTicketSize,
  getTokenNumberDecoder,
  getTokenNumberSize,
  TICKET_DISCRIMINATOR,
  TICKET_SEED,
  TOKEN_NUMBER_DISCRIMINATOR,
} from "../../generated/bench";
import { refundWaits, tokensWaitingIn } from "../chain/ticket-seal";

/** A depositor's ticket in a mint's trusted sale: `["ticket", mint, depositor]`. */
export async function findTicketAddress(
  mint: Address,
  depositor: Address,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<Address> {
  const encoder = getAddressEncoder();
  const [ticket] = await getProgramDerivedAddress({
    programAddress,
    seeds: [TICKET_SEED, encoder.encode(mint), encoder.encode(depositor)],
  });
  return ticket;
}

/** An account as a chain reader gives it: the program that owns it, and what it holds. */
export type TicketAccount = { owner: Address; data: Uint8Array };

const isAll = (seal: Uint8Array, byte: number) =>
  seal.every((each) => each === byte);

/** An order in a trusted sale, as its ticket holds it. */
export type TicketOrder = {
  /** Lamports deposited and not taken back. */
  amount: bigint;
  /**
   * The seal of its trust level, from the last deposit's approval; all
   * zero in a ticket from before levels existed, whose order has no limit.
   */
  seal: Uint8Array;
};

/**
 * What a ticket holds: an order, or what waits for the depositor after the
 * payout (app/lib/chain/ticket-seal.ts says which by the seal).
 *
 * - `refund_waiting` (the seal all 0xFF, `REFUND_WAITING`): the payout
 *   paid the tokens; the refund, the ticket's amount, waits for
 *   `claim_refund`.
 * - `tokens_waiting` (the seal 24 bytes of 0xFE, then the tokens): the
 *   depositor's token account couldn't take the tokens (the second
 *   review's H-04), which wait in the payout vault for `claim_tokens`. The
 *   ticket's amount is a refund that waits too, or 0.
 *
 * Neither is an order: nothing of it is in the sale any more.
 */
export type TicketHolding =
  | { kind: "order"; order: TicketOrder }
  | { kind: "refund_waiting"; refund: bigint }
  | { kind: "tokens_waiting"; tokens: bigint; refund: bigint };

/**
 * What `depositor`'s ticket in `mint`'s trusted sale holds, from the
 * account at its address (`TicketHolding`); null where nothing lives
 * there, where what lives there isn't the program's ticket of this
 * depositor for this mint (nothing else is taken for one), and where it
 * holds nothing at all.
 */
export function ticketOf(
  account: TicketAccount | null,
  expected: { mint: Address; depositor: Address; programAddress?: Address }
): TicketHolding | null {
  const programAddress = expected.programAddress ?? BENCH_PROGRAM_ADDRESS;
  if (
    !account ||
    account.owner !== programAddress ||
    account.data.length !== getTicketSize() ||
    !TICKET_DISCRIMINATOR.every((byte, i) => account.data[i] === byte)
  )
    return null;
  let ticket;
  try {
    ticket = getTicketDecoder().decode(account.data);
  } catch {
    return null;
  }
  if (ticket.mint !== expected.mint || ticket.depositor !== expected.depositor)
    return null;
  const seal = Uint8Array.from(ticket.seal);
  // Tokens that wait are something held, with or without a refund beside
  // them.
  const tokens = tokensWaitingIn(seal);
  if (tokens !== null)
    return { kind: "tokens_waiting", tokens, refund: ticket.amount };
  if (ticket.amount === 0n) return null;
  if (refundWaits(seal))
    return { kind: "refund_waiting", refund: ticket.amount };
  return { kind: "order", order: { amount: ticket.amount, seal } };
}

/**
 * `depositor`'s order in `mint`'s trusted sale, from the account at their
 * ticket's address; null where `ticketOf` finds none: nothing there, not
 * the program's ticket of this depositor for this mint, nothing in it, or
 * what waits after the payout (a refund, or tokens): that is no order any
 * more.
 */
export function orderOf(
  account: TicketAccount | null,
  expected: { mint: Address; depositor: Address; programAddress?: Address }
): TicketOrder | null {
  const held = ticketOf(account, expected);
  return held?.kind === "order" ? held.order : null;
}

/**
 * The lamports `depositor` has in `mint`'s trusted sale, from the account
 * at their ticket's address: 0 where `orderOf` finds no order.
 */
export function depositOf(
  account: TicketAccount | null,
  expected: { mint: Address; depositor: Address; programAddress?: Address }
): bigint {
  return orderOf(account, expected)?.amount ?? 0n;
}

/**
 * What a ticket's seal says of its level: `none` without an order (and
 * after the payout: a refund or tokens that wait, ticket-seal.ts),
 * `unsealed` for a ticket from before levels existed (no limit, nothing to
 * look up), `sealed` for one whose level only its seal names.
 */
export function sealKind(
  seal: Uint8Array | null
): "none" | "unsealed" | "sealed" {
  if (seal === null || refundWaits(seal) || tokensWaitingIn(seal) !== null)
    return "none";
  return isAll(seal, 0) ? "unsealed" : "sealed";
}

/** What reads the chain for a member's own position: several accounts as they were at one moment. */
export type PositionReader = {
  accounts(
    addresses: readonly Address[]
  ): Promise<((TicketAccount & { lamports: bigint }) | null)[]>;
};

/** A member's own side of a trusted sale. */
export type OwnPosition = {
  /** The SOL in their wallet. */
  walletLamports: bigint;
  /** What they have deposited and not taken back. */
  deposit: bigint;
  /**
   * The seal of their order's trust level (`TicketOrder`); null without an
   * order. Their level itself is only theirs and Bench's to read
   * (app/lib/trusted-sale/own-level.ts).
   */
  seal: Uint8Array | null;
  /**
   * Whether the program keeps this mint under the token's number
   * (`["token_number", n]`): the page's own check that the sale it shows,
   * whose mint Bench's server named, is the token with that number. A
   * deposit is offered only where it is.
   */
  mintConfirmed: boolean;
  /**
   * The member's associated token account of the mint, where the payout pays
   * their tokens: since the second review's H-11 a deposit opens it, paid by
   * their wallet. `open` where an SPL Token account is there (the deposit's
   * creation then does nothing and costs nothing); otherwise the lamports
   * already at its address, which count towards its rent (anyone can send
   * SOL to an address). decisions.ts works out what the deposit pays.
   */
  tokenAccount: { open: true } | { open: false; lamports: bigint };
};

/**
 * The mint the program keeps under a token's number, from `account`; null
 * if the account isn't the program's record of a number.
 */
function numberedMint(
  account: TicketAccount | null,
  programAddress: Address
): Address | null {
  if (
    !account ||
    account.owner !== programAddress ||
    account.data.length !== getTokenNumberSize() ||
    !TOKEN_NUMBER_DISCRIMINATOR.every((byte, i) => account.data[i] === byte)
  )
    return null;
  try {
    return getTokenNumberDecoder().decode(account.data).mint;
  } catch {
    return null;
  }
}

/**
 * The member's wallet, their ticket in `mint`'s sale, the program's record
 * of the token's number and the member's associated token account of the
 * mint, in one request: so what they can still deposit, what they have
 * deposited, which token the sale is and what a deposit pays to open their
 * token account are one moment of the chain.
 */
export async function loadOwnPosition(
  reader: PositionReader,
  input: { programId: Address; mint: Address; wallet: Address; number: number }
): Promise<OwnPosition> {
  // A number that can't be a token's is no token's.
  if (
    !Number.isInteger(input.number) ||
    input.number < 0 ||
    input.number > 0xffff_ffff
  )
    throw new Error("Not a token number");
  const [ticket, [numberRecord], [tokenAccount]] = await Promise.all([
    findTicketAddress(input.mint, input.wallet, input.programId),
    findTokenNumberPda(
      { number: input.number },
      { programAddress: input.programId }
    ),
    findAssociatedTokenPda({
      owner: input.wallet,
      mint: input.mint,
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
    }),
  ]);
  const accounts = await reader.accounts([
    input.wallet,
    ticket,
    numberRecord,
    tokenAccount,
  ]);
  if (accounts.length !== 4)
    throw new Error("The accounts read don't match the ones asked for");
  const [wallet, held, numbered, tokens] = accounts;
  const order = orderOf(held, {
    mint: input.mint,
    depositor: input.wallet,
    programAddress: input.programId,
  });
  return {
    walletLamports: wallet?.lamports ?? 0n,
    deposit: order?.amount ?? 0n,
    seal: order?.seal ?? null,
    mintConfirmed: numberedMint(numbered, input.programId) === input.mint,
    // Whoever it is held by: the creation pays nothing where a token account
    // is there (one handed to another wallet makes the deposit fail instead).
    tokenAccount:
      tokens?.owner === TOKEN_PROGRAM_ADDRESS
        ? { open: true }
        : { open: false, lamports: tokens?.lamports ?? 0n },
  };
}
