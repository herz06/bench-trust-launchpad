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
  DLMM_CLAIM_FEES_DISCRIMINATOR,
  DLMM_COLLECT_FEES_DISCRIMINATOR,
  DLMM_WITHDRAW_ALL_DISCRIMINATOR,
  RESEED_DISCRIMINATOR,
  WITHDRAW_ALL_DISCRIMINATOR,
} from "../../generated/bench";
import { programCalledItself } from "../chain/program-data";
import { selfCallEventAt } from "../chain/self-calls";
import { decodeBenchEvent, readBenchEvents } from "./program-logs";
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
 * (docs/docs-index.md, step 8), on either AMM.
 *
 * Two things say it, and they are worth different amounts:
 * - **The instructions that ran**, the transaction's own and the ones other
 *   programs called. The node keeps them whole, and nobody can write one
 *   that didn't run. They say what happened: which of the seven
 *   instructions below ran for the token, and in which order.
 * - **The events**, which carry the amounts. Each of the seven emits
 *   exactly one when it succeeds, and a transaction that landed has no
 *   instruction that failed. Where an event is depends on the AMM:
 *   - DAMM v2's four (`withdraw_all`, `reseed`, `claim_fees`,
 *     `collect_fees`) write theirs into the logs (program-logs.ts). A
 *     transaction's logs are cut off after 10,000 bytes, and whoever sends
 *     it can fill them.
 *   - DLMM Pro's three (`dlmm_withdraw_all`, `dlmm_claim_fees`,
 *     `dlmm_collect_fees`) write theirs as a call of Bench's program to
 *     itself, which the node lists among the instructions: nobody else can
 *     make one, nothing cuts it off, and it is the first instruction of
 *     Bench's program after the one that wrote it
 *     (app/lib/chain/self-calls.ts). Its amounts are a DLMM Pro
 *     instruction's, if it is an event of the instruction's kind and token;
 *     the logs never are. Anything else in its place: the instruction is
 *     reported without its event, and the transaction is `unreadable`.
 *
 * In whole logs the token's events are its DAMM v2 instructions, one each,
 * in the same order. Only then are the amounts taken from them:
 * - Logs cut off or missing: every instruction is still reported, without
 *   its event. Even an event read before the cut isn't used.
 * - Whole logs that say something else than DAMM v2's instructions (an
 *   event too many, too few, or of another kind): every one of them is
 *   reported without its event, and the transaction is `unreadable`:
 *   somebody has to look at it.
 * - No instructions from the node: whole logs without any of the token's
 *   events still say that nothing ran, unless they show Bench's program
 *   calling itself (program-data.ts: programCalledItself). That is a DLMM
 *   Pro instruction's event, of a token the logs don't say. Anything else
 *   is `unreadable`, and nothing is reported.
 *
 * **A DAMM v2 collection is the exception.** `collect_fees` is the one of
 * the four that anyone can send as often as they like: a pull and a claim
 * need the owner's signature, and `reseed` runs once for each restart a
 * pull left. So anyone can put a collection behind enough log lines of
 * their own to cut its event off, for a transaction's fee each time. Where
 * the logs don't give a collection's event (the first two cases above; in
 * the second the transaction stays `unreadable`), it is reported with the
 * amounts of the transfers it made (`collectionAmounts`). Those are among
 * the instructions that ran, so nobody can cut them off or write one:
 * - What a collection called lies between it and the next instruction of
 *   Bench's program: a DAMM v2 instruction of Bench's doesn't call the
 *   program, which calls itself only for a DLMM Pro instruction's event,
 *   after everything that instruction called. A program that called the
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
 * A DLMM Pro collection needs no such exception: nothing cuts its event
 * off.
 *
 * So nothing is ever reported that didn't run, an amount is only ever the
 * program's own (its event's, or what a collection itself moved), and a
 * transaction that merely names the token (anyone can send one) reports
 * nothing, whatever its logs look like.
 *
 * Nothing here logs.
 */

/** A log line that starts one of the transaction's own instructions. */
const TOP_LEVEL_INVOKE = /^Program \S+ invoke \[1\]$/;

/**
 * Where an instruction's event is: in the logs (DAMM v2's instructions), or
 * in the program's call to itself that follows it (DLMM Pro's).
 */
type EventSource = "log" | "self-call";

/**
 * The seven instructions, with the place of the token's mint among each
 * one's accounts (the generated client has the same order; the tests hold
 * the two together), and where each writes its event.
 */
const INSTRUCTIONS: readonly {
  kind: ParsedBenchEvent["kind"];
  discriminator: ReadonlyUint8Array;
  mintAt: number;
  source: EventSource;
}[] = [
  {
    kind: "pulled",
    discriminator: WITHDRAW_ALL_DISCRIMINATOR,
    mintAt: 6,
    source: "log",
  },
  {
    kind: "reseeded",
    discriminator: RESEED_DISCRIMINATOR,
    mintAt: 3,
    source: "log",
  },
  {
    kind: "fees_claimed",
    discriminator: CLAIM_FEES_DISCRIMINATOR,
    mintAt: 4,
    source: "log",
  },
  {
    kind: "fees_collected",
    discriminator: COLLECT_FEES_DISCRIMINATOR,
    mintAt: 3,
    source: "log",
  },
  {
    kind: "pulled",
    discriminator: DLMM_WITHDRAW_ALL_DISCRIMINATOR,
    mintAt: 7,
    source: "self-call",
  },
  {
    kind: "fees_claimed",
    discriminator: DLMM_CLAIM_FEES_DISCRIMINATOR,
    mintAt: 5,
    source: "self-call",
  },
  {
    kind: "fees_collected",
    discriminator: DLMM_COLLECT_FEES_DISCRIMINATOR,
    mintAt: 4,
    source: "self-call",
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

/** One of the seven instructions that ran for a token. */
export type BenchInstructionAt = {
  kind: ParsedBenchEvent["kind"];
  /** Its place in the transaction's list of instructions, from 0. */
  at: number;
};

/** The same, with where its event is. */
type BenchRun = BenchInstructionAt & { source: EventSource };

/** Which of the seven ran for `mint`, as `benchInstructionsAt` says, each with where its event is. */
function benchRunsAt(
  instructions: readonly WatchInstruction[],
  mint: Address,
  programAddress: Address
): BenchRun[] {
  const ran: BenchRun[] = [];
  instructions.forEach((instruction, at) => {
    if (instruction.programAddress !== programAddress) return;
    const found = INSTRUCTIONS.find(({ discriminator }) =>
      startsWith(instruction.data, discriminator)
    );
    if (found && instruction.accounts[found.mintAt] === mint)
      ran.push({ kind: found.kind, at, source: found.source });
  });
  return ran;
}

/**
 * Which of the seven instructions ran for `mint`, in the order they ran,
 * each with its place in `instructions`. Bench's other instructions (its
 * calls to itself among them), and these for another token, are passed
 * over.
 */
export function benchInstructionsAt(
  instructions: readonly WatchInstruction[],
  mint: Address,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): BenchInstructionAt[] {
  return benchRunsAt(instructions, mint, programAddress).map(
    ({ kind, at }) => ({ kind, at })
  );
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
    // Bench's program calls itself only for a DLMM Pro instruction's event,
    // never inside a DAMM v2 collection: its next instruction is where what
    // this one called ends.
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
  const { logMessages } = transaction;
  const logs = logMessages
    ? readBenchEvents(logMessages, {
        mint: options.mint,
        programAddress,
      })
    : null;
  const whole = logs !== null && logs.readable;

  const { instructions } = transaction;
  if (!instructions)
    return {
      actions: [],
      // Whole logs without an event, and without a call of the program to
      // itself (a DLMM Pro instruction's event): none of the seven ran.
      unreadable: !(
        whole &&
        logs.events.length === 0 &&
        !programCalledItself(logMessages ?? [], programAddress)
      ),
    };

  const ran = benchRunsAt(instructions, options.mint, programAddress);
  /** The DAMM v2 instructions, whose events are in the logs. */
  const logged = ran.filter(({ source }) => source === "log");
  /** A collection's event made of the transfers it made; null if they don't add up. */
  const collected = (at: number): ParsedBenchEvent | null => {
    const amounts = collectionAmounts(instructions, at, programAddress);
    return (
      amounts && { kind: "fees_collected", mint: options.mint, ...amounts }
    );
  };
  /** A DLMM Pro instruction's event: the program's call to itself after it, if that is an event of the instruction's kind and token. */
  const selfCalled = ({ kind, at }: BenchRun): ParsedBenchEvent | null => {
    const bytes = selfCallEventAt(instructions, at, programAddress);
    const event = bytes && decodeBenchEvent(bytes);
    return event && event.kind === kind && event.mint === options.mint
      ? event
      : null;
  };
  // What the logs show must be what DAMM v2's instructions ran: all of it
  // if they are whole, the first of it if they were cut off.
  const events = logs?.events ?? [];
  const agree =
    (whole
      ? events.length === logged.length
      : events.length <= logged.length) &&
    events.every((event, at) => event.kind === logged[at]?.kind);
  /** The next of the logs' events, in the order DAMM v2's instructions ran. */
  let next = 0;
  const actions: BenchAction[] = ran.map((run) => {
    if (run.source === "self-call")
      return { kind: run.kind, event: selfCalled(run) };
    if (agree && whole) return { kind: run.kind, event: events[next++] };
    // What ran where the logs don't say how much: only a collection can
    // still come with amounts.
    return {
      kind: run.kind,
      event: run.kind === "fees_collected" ? collected(run.at) : null,
    };
  });
  // A DLMM Pro instruction without its event has to be looked at, as logs
  // that say something else than what ran do.
  const selfCallMissing = ran.some(
    ({ source }, at) => source === "self-call" && actions[at].event === null
  );
  // Whole logs that show the program calling itself (a DLMM Pro
  // instruction's event), where the node's list holds no more instructions
  // than the transaction's own: the list is missing what they called, so a
  // DLMM Pro instruction another program called could hide in it. Looked
  // at, never read as "nothing ran" (a node gives such a list only by
  // mistake). DAMM v2's never show that, so nothing changes for them.
  const callsMissing =
    whole &&
    programCalledItself(logMessages ?? [], programAddress) &&
    instructions.length <=
      (logMessages ?? []).filter((line) => TOP_LEVEL_INVOKE.test(line)).length;
  return { actions, unreadable: !agree || selfCallMissing || callsMissing };
}

/**
 * The same in the shape a transaction's logs alone are read in, for the
 * pull watch (pull-watch.ts), which asks what Bench's own instructions took
 * out of a pool: the token's events, and `readable` only if every
 * instruction that ran for it came with its event. Anything less excuses
 * nothing there. A collection's amounts read from its own transfers count
 * as its event where its logs were cut off: what it took out of the pool is
 * known.
 *
 * The watch asks this of a transaction the node gave without logs too. A
 * DLMM Pro instruction's event is there all the same (its call to itself),
 * but a DAMM v2 instruction of the token's leaves such a transaction
 * unreadable, even a collection whose transfers add up: on DAMM v2 the
 * watch excuses nothing without logs.
 */
export function benchEventsOf(
  transaction: Pick<WatchTransaction, "logMessages" | "instructions">,
  options: { mint: Address; programAddress?: Address }
): ParsedLogs {
  const { actions, unreadable } = readBenchActions(transaction, options);
  const events = actions.flatMap(({ event }) => (event ? [event] : []));
  const dammWithoutLogs =
    !transaction.logMessages &&
    transaction.instructions !== null &&
    benchRunsAt(
      transaction.instructions,
      options.mint,
      options.programAddress ?? BENCH_PROGRAM_ADDRESS
    ).some(({ source }) => source === "log");
  return {
    events,
    readable:
      !unreadable && !dammWithoutLogs && events.length === actions.length,
  };
}
