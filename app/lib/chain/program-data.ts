import { getBase64Encoder, type Address } from "@solana/kit";
import { BENCH_PROGRAM_ADDRESS } from "../../generated/bench";

/**
 * What a program wrote as `Program data:` lines in a landed transaction's
 * logs while it was the one running: how Bench's own events are read, on
 * the server (app/lib/server/program-logs.ts) and in a member's own browser
 * (a trusted sale's payout, app/lib/chain/payouts.ts). Pure, and no
 * server-only code.
 *
 * The program emits an event as one log line, `Program data: <base64>`: an
 * 8-byte discriminator, then the fields. A line like that says nothing of
 * who wrote it. Any program can write one, and Bench's instructions can run
 * under another program, which could print a look-alike of its own next to
 * the real one. So a line counts only while the program is the one running:
 * the logs are walked with the stack of programs the runtime's own lines
 * open and close.
 *
 * - `Program <address> invoke [<depth>]` opens a frame, `Program <address>
 *   success` closes it. A program can't write either: whatever it logs comes
 *   out as `Program log: …` or `Program data: …`.
 * - One element of the node's list is one line, whatever it contains: a log
 *   text with a line break in it is still one program's text.
 * - Solana keeps 10,000 bytes of a transaction's logs. Past that the list
 *   ends with `Log truncated`, and whatever came after is gone: the lines
 *   before it stand, and the result says the logs weren't whole.
 * - Frames that don't add up (a depth that skips, a close without its open,
 *   a `failed` line in a transaction that landed) are not read on: the
 *   result says so.
 */

// An address in base58: what the runtime's own frame lines name. A program's
// own text can't take its place (it follows `Program log: `).
const ADDRESS = "[1-9A-HJ-NP-Za-km-z]{32,44}";
const INVOKE = new RegExp(`^Program (${ADDRESS}) invoke \\[(\\d+)\\]$`);
const SUCCESS = new RegExp(`^Program (${ADDRESS}) success$`);
const FAILED = new RegExp(`^Program (${ADDRESS}) failed: `);
const DATA = "Program data: ";
/** The runtime's last line when it stopped keeping a transaction's logs. */
const TRUNCATED = "Log truncated";

/** The bytes of an event line's base64; null if it isn't one piece of base64. */
function eventBytes(text: string): Uint8Array | null {
  // An Anchor event is one piece; a line of several pieces is something else.
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text)) return null;
  try {
    return new Uint8Array(getBase64Encoder().encode(text));
  } catch {
    return null;
  }
}

/** A program's own `Program data:` lines in a transaction's logs. */
export type ProgramData = {
  /** Each line's bytes, in the order the program logged them. */
  data: Uint8Array[];
  /**
   * False if the logs were cut off or their frames don't add up: then `data`
   * holds what was read before that.
   */
  readable: boolean;
};

/**
 * What a program wrote as `Program data:` lines while it was the one
 * running, in a transaction that landed. Default: Bench's program. A line
 * that isn't one piece of base64 is passed over.
 */
export function readProgramData(
  logMessages: readonly string[],
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): ProgramData {
  const data: Uint8Array[] = [];
  /** The programs running, the outermost first. */
  const stack: string[] = [];
  const unreadable = (): ProgramData => ({ data, readable: false });

  for (const line of logMessages) {
    if (line === TRUNCATED) return unreadable();

    const invoke = INVOKE.exec(line);
    if (invoke) {
      // The runtime numbers a frame by its depth, from 1.
      if (Number(invoke[2]) !== stack.length + 1) return unreadable();
      stack.push(invoke[1]);
      continue;
    }
    const success = SUCCESS.exec(line);
    if (success) {
      if (stack.pop() !== success[1]) return unreadable();
      continue;
    }
    // A transaction that landed has no failed frame: these aren't its logs.
    if (FAILED.test(line)) return unreadable();

    if (!line.startsWith(DATA) || stack.at(-1) !== programAddress) continue;
    const bytes = eventBytes(line.slice(DATA.length));
    if (bytes) data.push(bytes);
  }
  // Logs that end inside a frame were cut off without saying so.
  return { data, readable: stack.length === 0 };
}

/**
 * Whether the logs show the program called by itself: a frame of it opened
 * directly inside its own. Bench's program does that only to write the
 * event of one of its DLMM Pro instructions (app/lib/chain/self-calls.ts),
 * and the logs show the call, not the event: logs without a `Program data:`
 * line of Bench's can still hide one. Read as far as the frames add up, as
 * above; whatever comes after a cut or a frame that doesn't add up isn't.
 * Default: Bench's program.
 */
export function programCalledItself(
  logMessages: readonly string[],
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): boolean {
  /** The programs running, the outermost first. */
  const stack: string[] = [];
  for (const line of logMessages) {
    if (line === TRUNCATED || FAILED.test(line)) return false;
    const invoke = INVOKE.exec(line);
    if (invoke) {
      if (Number(invoke[2]) !== stack.length + 1) return false;
      if (invoke[1] === programAddress && stack.at(-1) === programAddress)
        return true;
      stack.push(invoke[1]);
      continue;
    }
    const success = SUCCESS.exec(line);
    if (success && stack.pop() !== success[1]) return false;
  }
  return false;
}
