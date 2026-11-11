import "server-only";
import { address, type Address, type ReadonlyUint8Array } from "@solana/kit";
import {
  TOKEN_PROGRAM_ADDRESS,
  TRANSFER_CHECKED_DISCRIMINATOR,
  TRANSFER_DISCRIMINATOR,
} from "@solana-program/token";
import {
  BENCH_PROGRAM_ADDRESS,
  CLAIM_FEES_DISCRIMINATOR,
  COLLECT_FEES_DISCRIMINATOR,
  RESEED_DISCRIMINATOR,
  WITHDRAW_ALL_DISCRIMINATOR,
} from "../../generated/bench";
import { readBenchEvents } from "./program-logs";
import type {
  BenchAction,
  BenchActions,
  ParsedBenchEvent,
  ParsedLogs,
  WatchInstruction,
  WatchTransaction,
} from "./token-events-types";

/**
 * What Bench's program did for one token in a landed transaction: its
 * pulls, the restarts `reseed` finished, its fee claims and collections
 * (docs/docs-index.md, step 8).
 *
 * Two things say it, and they are worth different amounts:
 * - **The instructions that ran**, the transaction's own and the ones other
 *   programs called. The node keeps them whole, and nobody can write one
 *   that didn't run. They say what happened: which of the four instructions
 *   ran for the token, and in which order.
 * - **The logs**, where the program's events carry the amounts
 *   (program-logs.ts). A transaction's logs are cut off after 10,000 bytes,
 *   and whoever sends it can fill them. They say how much.
 *
 * Each of the four instructions emits exactly one event when it succeeds,
 * and a transaction that landed has no instruction that failed. So in whole
 * logs the token's events are its instructions, one each, in the same
 * order. Only then are the amounts taken from them:
 * - Logs cut off or missing: every instruction is still reported, without
 *   its event. Even an event read before the cut isn't used.
 * - Whole logs that say something else than the instructions (an event too
 *   many, too few, or of another kind): every instruction is reported
 *   without its event, and the transaction is `unreadable`: somebody has to
 *   look at it.
 * - No instructions from the node: whole logs without any of the token's
 *   events still say that nothing ran. Anything else is `unreadable`, and
 *   nothing is reported.
 *
 * **A collection is the exception.** `collect_fees` is the one of the four
 * that anyone can send as often as they like: a pull and a claim need the
 * owner's signature, and `reseed` runs once for each restart a pull left.
 * So anyone can put a collection behind enough log lines of their own to
 * cut its event off, for a transaction's fee each time. Where the logs
 * don't give a collection's event (the first two cases above; in the
 * second the transaction stays `unreadable`), it is reported with the
 * amounts of the transfers it made (`collectionAmounts`). Those are among
 * the instructions that ran, so nobody can cut them off or write one:
 * - What a collection called lies between it and the next instruction of
 *   Bench's program, which never calls itself. A program that called the
 *   collection may have called more after it, in the same stretch: the
 *   next two points leave nothing of that to count.
 * - **Bench's half** is the one System Program transfer there from the
 *   token's SOL vault to `bench_fees`. Only Bench's program can sign for
 *   that vault, so nothing else can make such a transfer.
 * - **The fees claimed** are what the Token program's transfers there paid
 *   into the token's wrapped-SOL account. That account exists only inside
 *   the instruction, so nothing else can pay into it.
 * - **The owner's half** is the rest, as the program has it.
 * - Anything but one transfer to `bench_fees`, of more than nothing and of
 *   no more than was claimed, is not guessed at: the collection is
 *   reported without its event, like the other three. So is one with a
 *   transfer that can't be read.
 *
 * So nothing is ever reported that didn't run, an amount is only ever the
 * program's own (its event's, or what a collection itself moved), and a
 * transaction that merely names the token (anyone can send one) reports
 * nothing, whatever its logs look like.
 *
 * Nothing here logs.
 */

/**
 * The four instructions, with the place of the token's mint among each
 * one's accounts (the generated client has the same order; the tests hold
 * the two together).
 */
const INSTRUCTIONS: readonly {
  kind: ParsedBenchEvent["kind"];
  discriminator: ReadonlyUint8Array;
  mintAt: number;
}[] = [
  { kind: "pulled", discriminator: WITHDRAW_ALL_DISCRIMINATOR, mintAt: 6 },
  { kind: "reseeded", discriminator: RESEED_DISCRIMINATOR, mintAt: 3 },
  { kind: "fees_claimed", discriminator: CLAIM_FEES_DISCRIMINATOR, mintAt: 4 },
  {
    kind: "fees_collected",
    discriminator: COLLECT_FEES_DISCRIMINATOR,
    mintAt: 3,
  },
];

/**
 * The places of the accounts a collection's transfers name, among
 * `collect_fees`'s accounts (the generated client's order again, and the
 * tests hold these too): the token's SOL vault, its wrapped-SOL account
 * and the account Bench's half collects in. The program has checked each
 * by its seeds, or the instruction wouldn't have landed.
 */
const COLLECT_FEES_ACCOUNTS = { saleVaultAt: 6, pullWsolAt: 7, benchFeesAt: 8 };

const SYSTEM_PROGRAM_ADDRESS = address("11111111111111111111111111111111");
/** The System Program's `Transfer`: this tag as a u32, the lamports as a u64, from the first account to the second. */
const SYSTEM_TRANSFER = 2;

/**
 * The Token program's two transfers: the tag, then the amount as a u64.
 * `size` is the least data the program takes, and `destinationAt` the place
 * of the account that is paid.
 */
const TOKEN_TRANSFERS: readonly {
  tag: number;
  size: number;
  destinationAt: number;
}[] = [
  // Transfer: source, destination, authority.
  { tag: TRANSFER_DISCRIMINATOR, size: 9, destinationAt: 1 },
  // TransferChecked, with the mint's decimals after the amount: source, mint, destination, authority.
  { tag: TRANSFER_CHECKED_DISCRIMINATOR, size: 10, destinationAt: 2 },
];

const startsWith = (data: Uint8Array, bytes: ReadonlyUint8Array) =>
  bytes.every((byte, at) => data[at] === byte);

const view = (data: Uint8Array) =>
  new DataView(data.buffer, data.byteOffset, data.byteLength);

/** One of the four instructions that ran for a token. */
export type BenchInstructionAt = {
  kind: ParsedBenchEvent["kind"];
  /** Its place in the transaction's list of instructions, from 0. */
  at: number;
};

/**
 * Which of the four instructions ran for `mint`, in the order they ran,
 * each with its place in `instructions`. Bench's other instructions, and
 * these for another token, are passed over.
 */
export function benchInstructionsAt(
  instructions: readonly WatchInstruction[],
  mint: Address,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): BenchInstructionAt[] {
  const ran: BenchInstructionAt[] = [];
  instructions.forEach((instruction, at) => {
    if (instruction.programAddress !== programAddress) return;
    const found = INSTRUCTIONS.find(({ discriminator }) =>
      startsWith(instruction.data, discriminator)
    );
    if (found && instruction.accounts[found.mintAt] === mint)
      ran.push({ kind: found.kind, at });
  });
  return ran;
}

/** The same, as kinds alone. */
export function benchInstructionsFor(
  instructions: readonly WatchInstruction[],
  mint: Address,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): ParsedBenchEvent["kind"][] {
  return benchInstructionsAt(instructions, mint, programAddress).map(
    ({ kind }) => kind
  );
}

/** What a collection moved, in lamports: the amounts of its `FeesCollected` event. */
export type CollectionAmounts = {
  /** The position's fees it took out of the pool. */
  feesClaimed: bigint;
  /** Bench's half of them. */
  benchFees: bigint;
  /** The owner's half, left in the token's SOL vault. */
  kept: bigint;
};

/**
 * What the collection at `at` in a landed transaction's instructions moved,
 * read from the transfers it made (see above). null if `at` isn't a
 * `collect_fees` of Bench's program, or its transfers don't add up to a
 * collection: nothing is guessed.
 */
export function collectionAmounts(
  instructions: readonly WatchInstruction[],
  at: number,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): CollectionAmounts | null {
  const collect = instructions[at];
  if (
    !collect ||
    collect.programAddress !== programAddress ||
    !startsWith(collect.data, COLLECT_FEES_DISCRIMINATOR)
  )
    return null;
  const saleVault = collect.accounts[COLLECT_FEES_ACCOUNTS.saleVaultAt];
  const pullWsol = collect.accounts[COLLECT_FEES_ACCOUNTS.pullWsolAt];
  const benchFeesAccount = collect.accounts[COLLECT_FEES_ACCOUNTS.benchFeesAt];
  if (!saleVault || !pullWsol || !benchFeesAccount) return null;

  let feesClaimed = 0n;
  /** Every transfer from the SOL vault to `bench_fees`: a collection makes one. */
  const toBench: bigint[] = [];
  for (const called of instructions.slice(at + 1)) {
    // Bench's program never calls itself: its next instruction is where
    // what this one called ends.
    if (called.programAddress === programAddress) break;
    const { accounts, data } = called;
    if (called.programAddress === SYSTEM_PROGRAM_ADDRESS) {
      if (
        data.length < 4 ||
        view(data).getUint32(0, true) !== SYSTEM_TRANSFER ||
        accounts[0] !== saleVault ||
        accounts[1] !== benchFeesAccount
      )
        continue;
      if (data.length < 12) return null;
      toBench.push(view(data).getBigUint64(4, true));
    } else if (called.programAddress === TOKEN_PROGRAM_ADDRESS) {
      const transfer = TOKEN_TRANSFERS.find(({ tag }) => tag === data[0]);
      if (!transfer || accounts[transfer.destinationAt] !== pullWsol) continue;
      if (data.length < transfer.size) return null;
      feesClaimed += view(data).getBigUint64(1, true);
    }
  }
  const [benchFees] = toBench;
  if (toBench.length !== 1 || benchFees === 0n || feesClaimed < benchFees)
    return null;
  return { feesClaimed, benchFees, kept: feesClaimed - benchFees };
}

/**
 * What Bench's program did for `mint` in a transaction that landed (see
 * above). The caller leaves failed transactions out: nothing ran in them.
 */
export function readBenchActions(
  transaction: Pick<WatchTransaction, "logMessages" | "instructions">,
  options: { mint: Address; programAddress?: Address }
): BenchActions {
  const programAddress = options.programAddress ?? BENCH_PROGRAM_ADDRESS;
  const logs = transaction.logMessages
    ? readBenchEvents(transaction.logMessages, {
        mint: options.mint,
        programAddress,
      })
    : null;
  const whole = logs !== null && logs.readable;

  const { instructions } = transaction;
  if (!instructions)
    return {
      actions: [],
      // Whole logs without an event: none of the four ran.
      unreadable: !(whole && logs.events.length === 0),
    };

  const ran = benchInstructionsAt(instructions, options.mint, programAddress);
  /** A collection's event made of the transfers it made; null if they don't add up. */
  const collected = (at: number): ParsedBenchEvent | null => {
    const amounts = collectionAmounts(instructions, at, programAddress);
    return (
      amounts && { kind: "fees_collected", mint: options.mint, ...amounts }
    );
  };
  /** What ran, where the logs don't say how much: only a collection can still come with amounts. */
  const withoutEvents = (): BenchAction[] =>
    ran.map(({ kind, at }) => ({
      kind,
      event: kind === "fees_collected" ? collected(at) : null,
    }));
  // What the logs show must be what ran: all of it if they are whole, the
  // first of it if they were cut off.
  const events = logs?.events ?? [];
  const agree =
    (whole ? events.length === ran.length : events.length <= ran.length) &&
    events.every((event, at) => event.kind === ran[at]?.kind);
  if (!agree) return { actions: withoutEvents(), unreadable: true };
  if (!whole) return { actions: withoutEvents(), unreadable: false };
  return {
    actions: events.map((event) => ({ kind: event.kind, event })),
    unreadable: false,
  };
}

/**
 * The same in the shape a transaction's logs alone are read in, for the
 * pull watch (pull-watch.ts), which asks what Bench's own instructions took
 * out of a pool: the token's events, and `readable` only if every
 * instruction that ran for it came with its event. Anything less excuses
 * nothing there. A collection's amounts read from its own transfers count
 * as its event: what it took out of the pool is known.
 */
export function benchEventsOf(
  transaction: Pick<WatchTransaction, "logMessages" | "instructions">,
  options: { mint: Address; programAddress?: Address }
): ParsedLogs {
  const { actions, unreadable } = readBenchActions(transaction, options);
  const events = actions.flatMap(({ event }) => (event ? [event] : []));
  return {
    events,
    readable: !unreadable && events.length === actions.length,
  };
}
