import "server-only";
import {
  type Address,
  type FixedSizeDecoder,
  type ReadonlyUint8Array,
} from "@solana/kit";
import {
  FEES_CLAIMED_EVENT_DISCRIMINATOR,
  FEES_COLLECTED_EVENT_DISCRIMINATOR,
  getFeesClaimedEventDecoder,
  getFeesCollectedEventDecoder,
  getPulledEventDecoder,
  getReseededEventDecoder,
  PULLED_EVENT_DISCRIMINATOR,
  RESEEDED_EVENT_DISCRIMINATOR,
} from "../../generated/bench";
import { readProgramData, type ProgramData } from "../chain/program-data";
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
 * bytes (app/lib/chain/program-data.ts, which a member's browser reads a
 * trusted sale's payouts with too); `readBenchEvents` decodes the four
 * events the reader stores from them and passes Bench's other events over.
 *
 * The program's DLMM Pro instructions write the same events as a call of
 * the program to itself instead, which the node lists among the
 * instructions and never cuts off (app/lib/chain/self-calls.ts):
 * `decodeBenchEvent` reads one of those.
 * Nothing here logs.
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

// The walk through the frames is the browser's too, which reads a trusted
// sale's payouts with it: app/lib/chain/program-data.ts.
export { readProgramData, type ProgramData };

/** The one of the four kinds whose discriminator `bytes` start with. */
const kindOf = (bytes: Uint8Array) =>
  KINDS.find(({ discriminator }) =>
    discriminator.every((byte, at) => bytes[at] === byte)
  );

/**
 * One of the four events from its bytes, its discriminator first: as a DLMM
 * Pro instruction of Bench's writes it into its call to itself
 * (app/lib/chain/self-calls.ts; program-actions.ts reads them there). null
 * for anything else, Bench's other events included, and for one of the four
 * in another shape than this client knows: nothing of it can be trusted.
 */
export function decodeBenchEvent(bytes: Uint8Array): ParsedBenchEvent | null {
  const found = kindOf(bytes);
  return found && bytes.length === found.size ? found.decode(bytes) : null;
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
    const found = kindOf(bytes);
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
