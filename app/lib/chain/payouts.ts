import {
  getAddressDecoder,
  getAddressEncoder,
  getConstantDecoder,
  getHiddenPrefixDecoder,
  getProgramDerivedAddress,
  getStructDecoder,
  getU64Decoder,
  type Address,
} from "@solana/kit";
import {
  TOKEN_PROGRAM_ADDRESS,
  TRANSFER_CHECKED_DISCRIMINATOR,
  TRANSFER_DISCRIMINATOR,
} from "@solana-program/token";
import {
  BENCH_PROGRAM_ADDRESS,
  findTokenVaultPda,
  getPaidOutEventDecoder,
  PAID_OUT_EVENT_DISCRIMINATOR,
  PAYOUT_VAULT_SEED,
  type PaidOutEvent,
} from "../../generated/bench";
import { readProgramData } from "./program-data";
import type { WatchInstruction } from "./transactions";

/**
 * A trusted sale's payouts as a landed transaction shows them: for the
 * server's list of who came by a token through its sale
 * (app/lib/server/sale-payouts.ts), and for a member's own browser, which
 * works out what their tokens cost (app/lib/portfolio/cost.ts). Pure, and
 * no server-only code.
 *
 * The payout (anchor/programs/bench/src/instructions/payout.rs) moves each
 * depositor's share out of the payout vault (`["payout_vault", mint]` of
 * Bench's program), whose authority is the token's state: only Bench's
 * program can sign for it. Per paid ticket it emits `PaidOut` as a log line
 * in its own frame, and moves the order's tokens with the Token program's
 * Transfer, into the depositor's token account of the mint. Since step 15
 * an order is filled from the sale's start (the bottom-up fill): its tokens
 * are its share of the fill's one buy, `floor(weight * tokens_bought /
 * total_weight)`, and what the fill didn't take of its deposit goes back to
 * the wallet in SOL, straight out of the fill book (no instruction moves
 * it). The event names both: `filled`, what the tokens cost, and `refund`.
 * A ticket whose share floors to 0 moves no tokens and still emits its
 * event. With the last batch it moves the flooring dust into Bench's token
 * vault. A ticket whose depositor's token account can't take its tokens
 * moves none either: they wait, and a later claim pays them (below:
 * `TokensWaiting`, `TokensClaimed`).
 *
 * Devnet's history holds the events of before (16 bytes shorter, without
 * `filled` and `refund`): their tokens cost the whole deposit.
 */

/** The payout vault and Bench's token vault of `mint`: pure address math. */
export async function payoutVaultsOf(
  mint: Address,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<{ payoutVault: Address; tokenVault: Address }> {
  const [[payoutVault], [tokenVault]] = await Promise.all([
    getProgramDerivedAddress({
      programAddress,
      seeds: [PAYOUT_VAULT_SEED, getAddressEncoder().encode(mint)],
    }),
    findTokenVaultPda({ mint }, { programAddress }),
  ]);
  return { payoutVault, tokenVault };
}

// ---------------------------------------------------------------- a Token-program transfer

/** A Token-program transfer: the account paid from, the account paid, and the amount. */
export type TokenTransfer = {
  /** undefined where the instruction names fewer accounts than a transfer has: it can't be told where from. */
  source: Address | undefined;
  /** The same for the account paid. */
  destination: Address | undefined;
  amount: bigint;
};

/**
 * The Token program's two transfers: the tag, the least data it takes (the
 * amount as a u64 after the tag; TransferChecked has the decimals after
 * that), and the places of the account paid from and the account paid.
 */
const TRANSFERS: readonly {
  tag: number;
  size: number;
  sourceAt: number;
  destinationAt: number;
}[] = [
  // Transfer: source, destination, authority.
  { tag: TRANSFER_DISCRIMINATOR, size: 9, sourceAt: 0, destinationAt: 1 },
  // TransferChecked: source, mint, destination, authority.
  {
    tag: TRANSFER_CHECKED_DISCRIMINATOR,
    size: 10,
    sourceAt: 0,
    destinationAt: 2,
  },
];

/**
 * `instruction` as a transfer of the classic Token program (a payout vault
 * is a classic SPL token account: only that program moves its tokens);
 * null if it is anything else, or its data is too short to be one.
 */
export function tokenTransferOf(
  instruction: WatchInstruction
): TokenTransfer | null {
  const { programAddress, accounts, data } = instruction;
  if (programAddress !== TOKEN_PROGRAM_ADDRESS) return null;
  const transfer = TRANSFERS.find(({ tag }) => tag === data[0]);
  if (!transfer || data.length < transfer.size) return null;
  return {
    source: accounts[transfer.sourceAt],
    destination: accounts[transfer.destinationAt],
    amount: new DataView(
      data.buffer,
      data.byteOffset,
      data.byteLength
    ).getBigUint64(1, true),
  };
}

// ---------------------------------------------------------------- the PaidOut event

/**
 * A `PaidOut` event as the program emitted it. `filled` (the lamports of
 * the deposit the launch bought with: what the tokens cost) and `refund`
 * (what came back in SOL) are null in an event from before the fill, whose
 * whole deposit bought tokens.
 */
export type PaidOut = Omit<PaidOutEvent, "filled" | "refund"> & {
  filled: bigint | null;
  refund: bigint | null;
};

/** Bench's `PaidOut` events in a transaction's logs, and whether the logs could be read whole. */
export type PaidOutEvents = {
  /** In the order the program logged them. */
  events: PaidOut[];
  /**
   * False if the logs were cut off (Solana keeps 10,000 bytes of them), or
   * their frames don't add up: then an event that isn't among `events` may
   * still have been emitted.
   */
  readable: boolean;
};

const PAID_OUT_SIZE = getPaidOutEventDecoder().fixedSize;

/** The event before the fill: the same, without `filled` and `refund` at its end. */
const getEarlierPaidOutDecoder = () =>
  getHiddenPrefixDecoder(
    getStructDecoder([
      ["mint", getAddressDecoder()],
      ["depositor", getAddressDecoder()],
      ["deposit", getU64Decoder()],
      ["tokens", getU64Decoder()],
    ]),
    [getConstantDecoder(PAID_OUT_EVENT_DISCRIMINATOR)]
  );
const EARLIER_PAID_OUT_SIZE = getEarlierPaidOutDecoder().fixedSize;

/**
 * The `PaidOut` events Bench's program emitted in a landed transaction,
 * read from its own frames only (program-data.ts): another program can
 * print a look-alike, never in Bench's frame. An event is read in today's
 * shape, or in the one before the fill (`filled` and `refund` null). A
 * line of Bench's with the event's discriminator and any other length is
 * an event of another shape than this client knows: nothing after it is
 * trusted, and the logs count as not readable.
 */
export function paidOutEventsOf(
  logMessages: readonly string[] | null,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): PaidOutEvents {
  // No logs at all: nothing can be said of what was emitted.
  if (!logMessages) return { events: [], readable: false };
  const { data, readable } = readProgramData(logMessages, programAddress);
  const events: PaidOut[] = [];
  for (const bytes of data) {
    if (!startsWith(bytes, PAID_OUT_EVENT_DISCRIMINATOR)) continue;
    const event = paidOutOf(bytes);
    if (!event) return { events, readable: false };
    events.push(event);
  }
  return { events, readable };
}

const startsWith = (bytes: Uint8Array, discriminator: ArrayLike<number>) =>
  bytes.length >= 8 &&
  Array.from(discriminator).every((byte, at) => bytes[at] === byte);

/** A `PaidOut` line's bytes as the event, in today's shape or the one before the fill; null in any other. */
function paidOutOf(bytes: Uint8Array): PaidOut | null {
  if (bytes.length === PAID_OUT_SIZE)
    return getPaidOutEventDecoder().decode(bytes);
  if (bytes.length === EARLIER_PAID_OUT_SIZE)
    return {
      ...getEarlierPaidOutDecoder().decode(bytes),
      filled: null,
      refund: null,
    };
  return null;
}

// ---------------------------------------------------------------- tokens that wait, and their claim

/*
 * Since the second review's H-04 (2026-11-27) a payout doesn't fail over a
 * depositor's token account that can't take the tokens (it isn't there, is
 * held by another wallet, or has a delegate or a close authority): the
 * tokens wait in the payout vault (app/lib/chain/ticket-seal.ts). The
 * payout emits `PaidOut` as before, for what the ticket is owed, and
 * `TokensWaiting` beside it; it moves no tokens for that ticket. A later
 * `claim_tokens`, which anyone may send, pays them out of the payout vault
 * into a clean token account of the depositor's and emits `TokensClaimed`.
 *
 * Bench's client isn't generated from the program with these yet, so both
 * are read here by hand, as Anchor writes an event: its discriminator (the
 * first 8 bytes of sha256("event:<Name>"), payouts.test.ts works them out),
 * then its fields in Borsh, an address as its 32 bytes and a u64
 * little-endian. Only an event of exactly its size is read.
 */

/** `TokensWaiting`'s discriminator: sha256("event:TokensWaiting")[0..8]. */
export const TOKENS_WAITING_EVENT_DISCRIMINATOR: Uint8Array = Uint8Array.from([
  39, 136, 250, 32, 110, 4, 156, 96,
]);
/** `TokensClaimed`'s discriminator: sha256("event:TokensClaimed")[0..8]. */
export const TOKENS_CLAIMED_EVENT_DISCRIMINATOR: Uint8Array = Uint8Array.from([
  25, 128, 244, 55, 241, 136, 200, 91,
]);

/** `TokensWaiting { mint, depositor, tokens }`: a payout's tokens for `depositor` wait in the payout vault. */
export type TokensWaiting = {
  mint: Address;
  depositor: Address;
  tokens: bigint;
};
/** `TokensClaimed { mint, depositor, tokens, destination }`: they were paid into `destination`. */
export type TokensClaimed = TokensWaiting & { destination: Address };

/** The discriminator, two addresses and a u64. */
export const TOKENS_WAITING_EVENT_SIZE = 8 + 32 + 32 + 8;
/** The same, then the destination's address. */
export const TOKENS_CLAIMED_EVENT_SIZE = TOKENS_WAITING_EVENT_SIZE + 32;

/** `bytes` as a `TokensWaiting` event: its discriminator, and exactly its size; else null. */
export function decodeTokensWaiting(bytes: Uint8Array): TokensWaiting | null {
  if (
    bytes.length !== TOKENS_WAITING_EVENT_SIZE ||
    !startsWith(bytes, TOKENS_WAITING_EVENT_DISCRIMINATOR)
  )
    return null;
  const key = getAddressDecoder();
  return {
    mint: key.decode(bytes, 8),
    depositor: key.decode(bytes, 40),
    tokens: getU64Decoder().decode(bytes, 72),
  };
}

/** `bytes` as a `TokensClaimed` event: its discriminator, and exactly its size; else null. */
export function decodeTokensClaimed(bytes: Uint8Array): TokensClaimed | null {
  if (
    bytes.length !== TOKENS_CLAIMED_EVENT_SIZE ||
    !startsWith(bytes, TOKENS_CLAIMED_EVENT_DISCRIMINATOR)
  )
    return null;
  const key = getAddressDecoder();
  return {
    mint: key.decode(bytes, 8),
    depositor: key.decode(bytes, 40),
    tokens: getU64Decoder().decode(bytes, 72),
    destination: key.decode(bytes, 80),
  };
}

/** One of the events of Bench's that say where a sale's tokens went. */
export type PayoutEvent =
  | ({ kind: "paid_out" } & PaidOut)
  | ({ kind: "tokens_waiting" } & TokensWaiting)
  | ({ kind: "tokens_claimed" } & TokensClaimed);

/**
 * Bench's `PaidOut`, `TokensWaiting` and `TokensClaimed` events in a landed
 * transaction, in the order the program logged them, from its own frames
 * only, as `paidOutEventsOf` reads `PaidOut`. A line with one of their
 * discriminators and another length than the event's is of a shape this
 * client doesn't know: nothing after it is trusted, and the logs count as
 * not readable.
 */
export function payoutEventsOf(
  logMessages: readonly string[] | null,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): { events: PayoutEvent[]; readable: boolean } {
  if (!logMessages) return { events: [], readable: false };
  const { data, readable } = readProgramData(logMessages, programAddress);
  const events: PayoutEvent[] = [];
  for (const bytes of data) {
    let event: PayoutEvent | null;
    if (startsWith(bytes, PAID_OUT_EVENT_DISCRIMINATOR)) {
      const paid = paidOutOf(bytes);
      event = paid && { kind: "paid_out", ...paid };
    } else if (startsWith(bytes, TOKENS_WAITING_EVENT_DISCRIMINATOR)) {
      const waiting = decodeTokensWaiting(bytes);
      event = waiting && { kind: "tokens_waiting", ...waiting };
    } else if (startsWith(bytes, TOKENS_CLAIMED_EVENT_DISCRIMINATOR)) {
      const claimed = decodeTokensClaimed(bytes);
      event = claimed && { kind: "tokens_claimed", ...claimed };
    } else continue;
    if (!event) return { events, readable: false };
    events.push(event);
  }
  return { events, readable };
}
