import "server-only";
import {
  AccountRole,
  createNoopSigner,
  getAddressDecoder,
  getAddressEncoder,
  getI64Encoder,
  getProgramDerivedAddress,
  type Address,
  type Instruction,
} from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  FILL_BOOK_DISCRIMINATOR,
  FILL_BOOK_SEED,
  FILL_ORDERS_SEED,
  findGlobalPda,
  findTokenStatePda,
  FillPhase,
  getClaimRefundInstruction,
  getCloseStaleFillBookInstruction,
  getFillBookDecoder,
  getFillBookSize,
  getFillOrdersInstruction,
  getOpenFillBookInstruction,
  getRevealOrdersInstruction,
  type FillBook,
} from "../../generated/bench";
import { findDlmmPoolRecordAddress } from "../dlmm/bench-addresses";
import { NO_LIMIT } from "../trusted-sale/seal";
import { readProgramAccount } from "./launch-chain";
import type { AccountReader } from "./token-chain";

/**
 * A close's fill book on the chain (docs/creator-withdrawal-model.md, Closing
 * the trusted sale; the program's `instructions/fill.rs`): the small header
 * `["fill_book", mint, closed_at]` (`FillBook`) and the orders
 * `["fill_orders", mint, closed_at]`, a raw account the program reads at
 * fixed offsets (`fill.rs`, `FillOrders`). The builders of the instructions
 * that open, reveal, fill and close it, and the numbers the launcher sends
 * them with.
 */

/** The orders account: a 56-byte header, then 80 bytes an order, then three index arrays of 4 bytes. */
export const ORDERS_HEADER = 56;
export const ORDER_ENTRY_LENGTH = 80;
const BYTES_PER_ORDER = ORDER_ENTRY_LENGTH + 3 * 4;
/** An account grows by at most this many bytes in one instruction. */
export const MAX_GROWTH_PER_INSTRUCTION = 10_240;
/** The full size of the orders account of a sale of `capacity` orders. */
export const ordersSize = (capacity: number) =>
  ORDERS_HEADER + capacity * BYTES_PER_ORDER;
/** How many `open_fill_book` calls one transaction makes (each grows the account by 10,240 bytes). */
export const OPENS_PER_TRANSACTION = 4;

/**
 * Orders per reveal transaction: 40 make 3,217 bytes of the 4,096 a version 1
 * transaction may have (each names its ticket and carries a level and a
 * secret), and 128,000 to 165,000 compute units in the program's tests
 * (tests/fill.rs, `what_revealing_and_filling_cost`).
 */
export const REVEALS_PER_TRANSACTION = 40;
export const REVEAL_COMPUTE_UNITS_BASE = 60_000;
export const REVEAL_COMPUTE_UNITS_PER_ORDER = 6_000;
/**
 * The fill: about 1,800 compute units an order in the program's tests (120
 * orders in 217,716), budgeted at 2,500; at most `FILL_ORDERS_PER_CALL` a call.
 */
export const FILL_COMPUTE_UNITS_BASE = 50_000;
export const FILL_COMPUTE_UNITS_PER_ORDER = 2_500;
export const FILL_ORDERS_PER_CALL = 400;
/** The orders a launch fills in the same transaction as its two steps, at the most. */
export const FILL_IN_THE_LAUNCH_MAX_ORDERS = 300;
/** After the close, the orders may take this long to be revealed (the program's REVEAL_DEADLINE). */
export const REVEAL_DEADLINE_SECONDS = 86_400n;
/** A ticket's seal once its refund waits in it (the program's REFUND_WAITING). */
export const REFUND_WAITING_SEAL = new Uint8Array(32).fill(0xff);
const ZERO_SEAL = new Uint8Array(32);

const closeSeed = (closedAt: bigint) => getI64Encoder().encode(closedAt);

/** The close's fill book, `["fill_book", mint, closed_at]`. */
export async function findFillBookAddress(
  mint: Address,
  closedAt: bigint,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<Address> {
  const [address] = await getProgramDerivedAddress({
    programAddress,
    seeds: [
      FILL_BOOK_SEED,
      getAddressEncoder().encode(mint),
      closeSeed(closedAt),
    ],
  });
  return address;
}

/** The close's orders, `["fill_orders", mint, closed_at]`. */
export async function findFillOrdersAddress(
  mint: Address,
  closedAt: bigint,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<Address> {
  const [address] = await getProgramDerivedAddress({
    programAddress,
    seeds: [
      FILL_ORDERS_SEED,
      getAddressEncoder().encode(mint),
      closeSeed(closedAt),
    ],
  });
  return address;
}

/** The close's fill book; null where it doesn't exist (yet, or any more). */
export async function readFillBook(
  reader: Pick<AccountReader, "getAccount">,
  mint: Address,
  closedAt: bigint,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<FillBook | null> {
  const data = await readProgramAccount(
    reader,
    await findFillBookAddress(mint, closedAt, programAddress),
    programAddress,
    getFillBookSize(),
    FILL_BOOK_DISCRIMINATOR
  );
  return data ? getFillBookDecoder().decode(data) : null;
}

/** One order in the book. */
export type BookOrder = {
  /** The ticket it is. */
  ticket: Address;
  amount: bigint;
  level: bigint;
  /** Set by the fill: lamports it buys with, and its share of the tokens (scaled). */
  fill: bigint;
  weight: bigint;
};

/** How big the orders account is and which orders are in it: the first `count` entries. */
export type BookOrders = { size: number; orders: BookOrder[] };

/** The close's orders, the first `count` of them; null where the account doesn't exist. */
export async function readFillOrders(
  reader: Pick<AccountReader, "getAccount">,
  mint: Address,
  closedAt: bigint,
  count: number,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<BookOrders | null> {
  const account = await reader.getAccount(
    await findFillOrdersAddress(mint, closedAt, programAddress)
  );
  if (!account || account.owner !== programAddress) return null;
  const data = account.data;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const addresses = getAddressDecoder();
  const orders: BookOrder[] = [];
  for (let i = 0; i < count; i++) {
    const at = ORDERS_HEADER + i * ORDER_ENTRY_LENGTH;
    if (at + ORDER_ENTRY_LENGTH > data.length) break;
    orders.push({
      ticket: addresses.decode(data.subarray(at, at + 32)),
      amount: view.getBigUint64(at + 32, true),
      level: view.getBigUint64(at + 40, true),
      fill: view.getBigUint64(at + 48, true),
      weight:
        view.getBigUint64(at + 56, true) |
        (view.getBigUint64(at + 64, true) << 64n),
    });
  }
  return { size: data.length, orders };
}

/** Whether a ticket's seal is all zero: a ticket from before levels, revealed without a limit. */
export const isUnsealed = (seal: Uint8Array) =>
  seal.every((byte, i) => byte === ZERO_SEAL[i]);
/** Whether a ticket's refund waits in it (`REFUND_WAITING`). */
export const isRefundWaiting = (seal: Uint8Array) =>
  seal.every((byte, i) => byte === REFUND_WAITING_SEAL[i]);

type CloseRef = { owner: Address; mint: Address; closedAt: bigint };

async function closeAccounts(token: CloseRef, programAddress: Address) {
  const [tokenState] = await findTokenStatePda(
    { owner: token.owner },
    { programAddress }
  );
  return {
    tokenState,
    fillBook: await findFillBookAddress(
      token.mint,
      token.closedAt,
      programAddress
    ),
    fillOrders: await findFillOrdersAddress(
      token.mint,
      token.closedAt,
      programAddress
    ),
  };
}

/** `open_fill_book`: creates the close's book, or grows its orders by up to 10,240 bytes. */
export async function buildOpenFillBookInstruction(
  input: CloseRef & { payer: Address },
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<Instruction> {
  return getOpenFillBookInstruction(
    {
      payer: createNoopSigner(input.payer),
      ...(await closeAccounts(input, programAddress)),
    },
    { programAddress }
  );
}

/** An order to reveal: its ticket, and the level and secret its seal was made from. */
export type Reveal = { ticket: Address; level: bigint; secret: Uint8Array };

/** `reveal_orders` for `reveals`, the tickets named read-only after the instruction's own accounts. */
export async function buildRevealOrdersInstruction(
  input: CloseRef & { reveals: readonly Reveal[] },
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<Instruction> {
  const instruction = getRevealOrdersInstruction(
    {
      ...(await closeAccounts(input, programAddress)),
      levels: input.reveals.map((reveal) => reveal.level),
      secrets: input.reveals.map((reveal) => reveal.secret),
    },
    { programAddress }
  );
  return {
    ...instruction,
    accounts: [
      ...instruction.accounts,
      ...input.reveals.map((reveal) => ({
        address: reveal.ticket,
        role: AccountRole.READONLY,
      })),
    ],
  };
}

/** A ticket from before levels: revealed without a limit, whatever is given. */
export const unsealedReveal = (ticket: Address): Reveal => ({
  ticket,
  level: NO_LIMIT,
  secret: new Uint8Array(32),
});

/** `fill_orders`, at most `maxOrders` orders stopped in this call. */
export async function buildFillOrdersInstruction(
  input: CloseRef & { maxOrders: number },
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<Instruction> {
  const dlmmPool = await findDlmmPoolRecordAddress(input.mint, programAddress);
  return getFillOrdersInstruction(
    {
      ...(await closeAccounts(input, programAddress)),
      dlmmPool,
      maxOrders: input.maxOrders,
    },
    { programAddress }
  );
}

/** `claim_refund`: a refund that waited in `ticket` goes to its depositor's wallet. */
export async function buildClaimRefundInstruction(
  input: { benchPayer: Address; ticket: Address; depositor: Address },
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<Instruction> {
  const [global] = await findGlobalPda({ programAddress });
  return getClaimRefundInstruction(
    {
      global,
      benchPayer: input.benchPayer,
      ticket: input.ticket,
      wallet: input.depositor,
    },
    { programAddress }
  );
}

/** `close_stale_fill_book`: the book of a close that lapsed, or that a newer close replaced. */
export async function buildCloseStaleFillBookInstruction(
  input: CloseRef & { benchPayer: Address },
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<Instruction> {
  const [global] = await findGlobalPda({ programAddress });
  return getCloseStaleFillBookInstruction(
    {
      global,
      benchPayer: input.benchPayer,
      ...(await closeAccounts(input, programAddress)),
    },
    { programAddress }
  );
}

/** Whether the book's fill has ended (filled, or launched since). */
export const isFilled = (book: FillBook) =>
  book.phase === FillPhase.Filled || book.phase === FillPhase.Launched;
