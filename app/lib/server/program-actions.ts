import "server-only";
import type { Address, ReadonlyUint8Array } from "@solana/kit";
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
 * order. Only then are the amounts taken:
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
 * So nothing is ever reported that didn't run, an amount is only ever the
 * program's own, and a transaction that merely names the token (anyone can
 * send one) reports nothing, whatever its logs look like.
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
 * Which of the four instructions ran for `mint`, in the order they ran.
 * Bench's other instructions, and these for another token, are passed over.
 */
export function benchInstructionsFor(
  instructions: readonly WatchInstruction[],
  mint: Address,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): ParsedBenchEvent["kind"][] {
  const ran: ParsedBenchEvent["kind"][] = [];
  for (const instruction of instructions) {
    if (instruction.programAddress !== programAddress) continue;
    const found = INSTRUCTIONS.find(({ discriminator }) =>
      discriminator.every((byte, at) => instruction.data[at] === byte)
    );
    if (found && instruction.accounts[found.mintAt] === mint)
      ran.push(found.kind);
  }
  return ran;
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

  if (!transaction.instructions)
    return {
      actions: [],
      // Whole logs without an event: none of the four ran.
      unreadable: !(whole && logs.events.length === 0),
    };

  const ran = benchInstructionsFor(
    transaction.instructions,
    options.mint,
    programAddress
  );
  const withoutEvents = (): BenchAction[] =>
    ran.map((kind) => ({ kind, event: null }));
  // What the logs show must be what ran: all of it if they are whole, the
  // first of it if they were cut off.
  const events = logs?.events ?? [];
  const agree =
    (whole ? events.length === ran.length : events.length <= ran.length) &&
    events.every((event, at) => event.kind === ran[at]);
  if (!agree) return { actions: withoutEvents(), unreadable: true };
  if (!whole) return { actions: withoutEvents(), unreadable: false };
  return {
    actions: events.map((event) => ({ kind: event.kind, event })),
    unreadable: false,
  };
}

/**
 * The same as a transaction's logs alone would be read, for the pull watch
 * (pull-watch.ts), which asks what Bench's own instructions took out of a
 * pool: the token's events, and `readable` only if every instruction that
 * ran for it came with its event. Anything less excuses nothing there.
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
