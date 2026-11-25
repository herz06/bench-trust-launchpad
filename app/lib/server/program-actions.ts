import "server-only";
import type { Address, ReadonlyUint8Array } from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  DLMM_CLAIM_FEES_DISCRIMINATOR,
  DLMM_COLLECT_FEES_DISCRIMINATOR,
  DLMM_WITHDRAW_ALL_DISCRIMINATOR,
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
 * pulls, its fee claims and its collections (docs/docs-index.md, step 8).
 *
 * Two things say it:
 * - **The instructions that ran**, the transaction's own and the ones other
 *   programs called. The node keeps them whole, and nobody can write one
 *   that didn't run. They say what happened: which of the three
 *   instructions below ran for the token, and in which order.
 * - **The events**, which carry the amounts. Each of the three
 *   (`dlmm_withdraw_all`, `dlmm_claim_fees`, `dlmm_collect_fees`) emits
 *   exactly one when it succeeds, and a transaction that landed has no
 *   instruction that failed. It writes it as a call of Bench's program to
 *   itself, which the node lists among the instructions: nobody else can
 *   make one, nothing cuts it off, and it is the first instruction of
 *   Bench's program after the one that wrote it
 *   (app/lib/chain/self-calls.ts). Its amounts are the instruction's, if it
 *   is an event of the instruction's kind and token. Anything else in its
 *   place: the instruction is reported without its event, and the
 *   transaction is `unreadable`: somebody has to look at it.
 *
 * The logs never carry the amounts: none of the three writes its event
 * there, a transaction's logs are cut off after 10,000 bytes, and whoever
 * sends it can fill them. They are read for two things:
 * - An event of the token's in them (program-logs.ts) is none of the
 *   three's: something else ran, and the transaction is `unreadable`.
 * - No instructions from the node: whole logs without any of the token's
 *   events still say that nothing ran, unless they show Bench's program
 *   calling itself (program-data.ts: programCalledItself). That is an
 *   instruction's event, of a token the logs don't say. Anything else is
 *   `unreadable`, and nothing is reported.
 *
 * So nothing is ever reported that didn't run, an amount is only ever the
 * program's own, and a transaction that merely names the token (anyone can
 * send one) reports nothing, whatever its logs look like.
 *
 * Nothing here logs.
 */

/** A log line that starts one of the transaction's own instructions. */
const TOP_LEVEL_INVOKE = /^Program \S+ invoke \[1\]$/;

/**
 * The three instructions, with the place of the token's mint among each
 * one's accounts (the generated client has the same order; the tests hold
 * the two together).
 */
const INSTRUCTIONS: readonly {
  kind: ParsedBenchEvent["kind"];
  discriminator: ReadonlyUint8Array;
  mintAt: number;
}[] = [
  {
    kind: "pulled",
    discriminator: DLMM_WITHDRAW_ALL_DISCRIMINATOR,
    mintAt: 7,
  },
  {
    kind: "fees_claimed",
    discriminator: DLMM_CLAIM_FEES_DISCRIMINATOR,
    mintAt: 5,
  },
  {
    kind: "fees_collected",
    discriminator: DLMM_COLLECT_FEES_DISCRIMINATOR,
    mintAt: 4,
  },
];

const startsWith = (data: Uint8Array, bytes: ReadonlyUint8Array) =>
  bytes.every((byte, at) => data[at] === byte);

/** One of the three instructions that ran for a token. */
export type BenchInstructionAt = {
  kind: ParsedBenchEvent["kind"];
  /** Its place in the transaction's list of instructions, from 0. */
  at: number;
};

/**
 * Which of the three instructions ran for `mint`, in the order they ran,
 * each with its place in `instructions`. Bench's other instructions (its
 * calls to itself among them), and these for another token, are passed
 * over.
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
      // itself (an instruction's event): none of the three ran.
      unreadable: !(
        whole &&
        logs.events.length === 0 &&
        !programCalledItself(logMessages ?? [], programAddress)
      ),
    };

  /** An instruction's event: the program's call to itself after it, if that is an event of the instruction's kind and token. */
  const selfCalled = ({
    kind,
    at,
  }: BenchInstructionAt): ParsedBenchEvent | null => {
    const bytes = selfCallEventAt(instructions, at, programAddress);
    const event = bytes && decodeBenchEvent(bytes);
    return event && event.kind === kind && event.mint === options.mint
      ? event
      : null;
  };
  const actions: BenchAction[] = benchInstructionsAt(
    instructions,
    options.mint,
    programAddress
  ).map((run) => ({ kind: run.kind, event: selfCalled(run) }));
  // An event of the token's in the logs, whole or cut off: none of the three
  // writes one there, so something else ran. Looked at.
  const logged = (logs?.events.length ?? 0) > 0;
  // An instruction without its event has to be looked at too.
  const selfCallMissing = actions.some(({ event }) => event === null);
  // Whole logs that show the program calling itself (an instruction's
  // event), where the node's list holds no more instructions than the
  // transaction's own: the list is missing what they called, so an
  // instruction another program called could hide in it. Looked at, never
  // read as "nothing ran" (a node gives such a list only by mistake).
  // Two gaps are left, as both take a node that serves a list with whole
  // calls cut out of it:
  // - One of the token's instructions missing, with everything it called,
  //   from a list that still holds more than the transaction's own isn't
  //   seen, which matters only if a node drops a whole call from its list.
  // - A second call of the program to itself after an instruction's own
  //   event is passed over (self-calls.ts reads the first only), which
  //   matters only if a node drops the instruction that wrote that event
  //   and keeps the event.
  const callsMissing =
    whole &&
    programCalledItself(logMessages ?? [], programAddress) &&
    instructions.length <=
      (logMessages ?? []).filter((line) => TOP_LEVEL_INVOKE.test(line)).length;
  return { actions, unreadable: logged || selfCallMissing || callsMissing };
}

/**
 * The same in the shape a transaction's logs alone are read in, for the
 * pull watch (pull-watch.ts), which asks what Bench's own instructions took
 * out of a pool: the token's events, and `readable` only if every
 * instruction that ran for it came with its event. Anything less excuses
 * nothing there. The node may give the transaction without logs: each
 * event is there all the same (its call to itself).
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
