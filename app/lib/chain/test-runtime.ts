import type { Address } from "@solana/kit";
import type { WatchInstruction } from "./transactions";

/**
 * A made-up runtime for the property tests of Bench's event readers
 * (program-data.ts here, app/lib/server/program-logs.ts and
 * program-actions.ts): what ran in a landed transaction as a tree of calls,
 * and what a node gives for it, the way the runtime writes it.
 *
 * - **Instructions:** each of the transaction's own, followed by the ones
 *   called inside it, in the order they ran (as transactions.ts flattens
 *   them).
 * - **Logs:** the runtime opens a frame with `Program <id> invoke [<depth>]`
 *   and closes it with `Program <id> success` (after a `consumed` line for
 *   a program that isn't native). In between come the lines the program
 *   wrote itself, which always start `Program log: `, `Program data: ` or
 *   `Program return: `, and the frames of what it called. A program can't
 *   write a frame's line, nor `Log truncated`.
 * - **Cut off:** Solana keeps 10,000 bytes of logs; past that the list ends
 *   with `Log truncated` (`truncated`).
 *
 * Test-only: no module of the app imports this.
 */

/** One program's call: its instruction, and what happens inside it in order. */
export type Call = {
  instruction: WatchInstruction;
  /** Lines the program writes itself, and the calls it makes. */
  body: readonly (string | Call)[];
};

/** Programs that write no `consumed` line: the native ones the tests use. */
const NATIVE = new Set<string>(["11111111111111111111111111111111"]);

/** The line of what a program wrote, with the program whose frame was on top, and its place in the logs. */
export type OwnLine = { program: Address; line: string; at: number };

/**
 * The logs a node gives for `calls`, every line each program wrote as its
 * own, and the places in the logs of each call's own lines, by its
 * instruction.
 */
export function logsOf(calls: readonly Call[]): {
  logMessages: string[];
  own: OwnLine[];
  linesOf: Map<WatchInstruction, number[]>;
} {
  const logMessages: string[] = [];
  const own: OwnLine[] = [];
  const linesOf = new Map<WatchInstruction, number[]>();
  const walk = (call: Call, depth: number) => {
    const program = call.instruction.programAddress;
    const lines: number[] = [];
    linesOf.set(call.instruction, lines);
    logMessages.push(`Program ${program} invoke [${depth}]`);
    for (const part of call.body) {
      if (typeof part !== "string") {
        walk(part, depth + 1);
        continue;
      }
      own.push({ program, line: part, at: logMessages.length });
      lines.push(logMessages.length);
      logMessages.push(part);
    }
    if (!NATIVE.has(program))
      logMessages.push(
        `Program ${program} consumed ${1_000 + depth} of 200000 compute units`
      );
    logMessages.push(`Program ${program} success`);
  };
  for (const call of calls) walk(call, 1);
  return { logMessages, own, linesOf };
}

/** Every instruction that ran, each followed by what it called: as the node lists them. */
export function instructionsOf(calls: readonly Call[]): WatchInstruction[] {
  const out: WatchInstruction[] = [];
  const walk = (call: Call) => {
    out.push(call.instruction);
    for (const part of call.body) if (typeof part !== "string") walk(part);
  };
  for (const call of calls) walk(call);
  return out;
}

/** The runtime's last line once it stops keeping a transaction's logs. */
export const TRUNCATED = "Log truncated";

/** The logs as a node gives them when the runtime stopped keeping them after `kept` lines. */
export function truncated(
  logMessages: readonly string[],
  kept: number
): string[] {
  return [...logMessages.slice(0, kept), TRUNCATED];
}

/** Bytes as a `Program data:` line writes them. */
export const dataLine = (bytes: ArrayLike<number>) =>
  `Program data: ${Buffer.from(Uint8Array.from(bytes)).toString("base64")}`;
