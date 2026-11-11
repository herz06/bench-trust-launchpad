import "server-only";
import {
  getBase64Encoder,
  type Address,
  type FixedSizeDecoder,
  type ReadonlyUint8Array,
} from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  FEES_CLAIMED_EVENT_DISCRIMINATOR,
  FEES_COLLECTED_EVENT_DISCRIMINATOR,
  getFeesClaimedEventDecoder,
  getFeesCollectedEventDecoder,
  getPulledEventDecoder,
  getReseededEventDecoder,
  PULLED_EVENT_DISCRIMINATOR,
  RESEEDED_EVENT_DISCRIMINATOR,
} from "../../generated/bench";
import type { ParsedBenchEvent, ParsedLogs } from "./token-events-types";

/**
 * Bench's own events, read from a landed transaction's logs
 * (docs/docs-index.md, step 8).
 *
 * The program emits an event as one log line, `Program data: <base64>`: an
 * 8-byte discriminator, then the fields. A line like that says nothing of
 * who wrote it. Any program can write one, and `claim_fees`, `collect_fees`
 * and `reseed` can run under another program, which could print a
 * look-alike of its own next to the real one. So a line counts only while
 * Bench's program is the one running: the logs are walked with the stack of
 * programs the runtime's own lines open and close.
 *
 * - `Program <address> invoke [<depth>]` opens a frame, `Program <address>
 *   success` closes it. A program can't write either: whatever it logs comes
 *   out as `Program log: …` or `Program data: …`.
 * - One element of the node's list is one line, whatever it contains: a log
 *   text with a line break in it is still one program's text.
 * - Solana keeps 10,000 bytes of a transaction's logs. Past that the list
 *   ends with `Log truncated`, and whatever came after is gone: the events
 *   before it stand, and the result says the logs weren't whole.
 * - Frames that don't add up (a depth that skips, a close without its open,
 *   a `failed` line in a transaction that landed) are not read on: the
 *   result says so.
 *
 * `readProgramData` walks the frames and gives the program's own lines as
 * bytes; `readBenchEvents` decodes the four events the reader stores from
 * them and passes Bench's other events over. Nothing here logs.
 */

type Decoded = (bytes: Uint8Array) => ParsedBenchEvent;

/** An event's decoder, with the exact length its line must have. */
function kind<Event>(
  decoder: FixedSizeDecoder<Event>,
  parsed: (event: Event) => ParsedBenchEvent
): { size: number; decode: Decoded } {
  return {
    size: decoder.fixedSize,
    decode: (bytes) => parsed(decoder.decode(bytes)),
  };
}

const KINDS: readonly {
  discriminator: ReadonlyUint8Array;
  size: number;
  decode: Decoded;
}[] = [
  {
    discriminator: PULLED_EVENT_DISCRIMINATOR,
    ...kind(getPulledEventDecoder(), (event) => ({
      kind: "pulled",
      mint: event.mint,
      pulls: event.pulls,
      paid: event.paid,
      kept: event.kept,
      feesClaimed: event.feesClaimed,
      benchFees: event.benchFees,
      tokensSold: event.tokensSold,
      restartPending: event.restartPending,
    })),
  },
  {
    discriminator: RESEEDED_EVENT_DISCRIMINATOR,
    ...kind(getReseededEventDecoder(), (event) => ({
      kind: "reseeded",
      mint: event.mint,
      tokensSold: event.tokensSold,
      lamports: event.lamports,
    })),
  },
  {
    discriminator: FEES_CLAIMED_EVENT_DISCRIMINATOR,
    ...kind(getFeesClaimedEventDecoder(), (event) => ({
      kind: "fees_claimed",
      mint: event.mint,
      feesClaimed: event.feesClaimed,
      benchFees: event.benchFees,
      paid: event.paid,
    })),
  },
  {
    discriminator: FEES_COLLECTED_EVENT_DISCRIMINATOR,
    ...kind(getFeesCollectedEventDecoder(), (event) => ({
      kind: "fees_collected",
      mint: event.mint,
      feesClaimed: event.feesClaimed,
      benchFees: event.benchFees,
      kept: event.kept,
    })),
  },
];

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
 * The events Bench's program emitted in a transaction that landed, in the
 * order it logged them, and whether the logs could be read whole.
 *
 * With `mint`, only that token's events: a transaction can hold Bench's
 * instructions for several tokens.
 */
export function readBenchEvents(
  logMessages: readonly string[],
  options: { mint?: Address; programAddress?: Address } = {}
): ParsedLogs {
  const { data, readable } = readProgramData(
    logMessages,
    options.programAddress
  );
  const events: ParsedBenchEvent[] = [];
  for (const bytes of data) {
    const found = KINDS.find(({ discriminator }) =>
      discriminator.every((byte, at) => bytes[at] === byte)
    );
    // One of Bench's other events, which the reader doesn't store.
    if (!found) continue;
    // Bench's own event in another shape than this client knows: nothing of
    // it can be trusted.
    if (bytes.length !== found.size) return { events, readable: false };
    const event = found.decode(bytes);
    if (options.mint && event.mint !== options.mint) continue;
    events.push(event);
  }
  return { events, readable };
}
