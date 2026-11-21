import { sha256 } from "@noble/hashes/sha2.js";
import {
  getAddressDecoder,
  getAddressEncoder,
  isOffCurveAddress,
  type Address,
  type ReadonlyUint8Array,
} from "@solana/kit";
import { BENCH_PROGRAM_ADDRESS } from "../../generated/bench";
import type { WatchInstruction } from "./transactions";

/**
 * The events Bench's program writes as a call of the program to itself: those
 * of its DLMM Pro instructions (`emit_cpi!`; docs/dlmm-pro.md), read from the
 * instructions that ran in a landed transaction. Its DAMM v2 instructions
 * write theirs into the logs instead (program-data.ts).
 *
 * Unlike the logs, the instructions are never cut off, and nobody else can
 * write one there:
 * - Anchor takes an instruction of the program whose data starts with
 *   `EVENT_CALL_TAG` as an event, and refuses it unless its first account is
 *   the program's event authority (`["__event_authority"]` under the
 *   program), signing. Only the program can sign for that address, by its
 *   seeds: a transaction's own instruction can't (no transaction is signed
 *   by a program's address), nor can another program. And no instruction of
 *   Bench's starts with the tag (the test holds every one the generated
 *   client knows against it).
 * - Bench's program hands its event authority to no other program, and
 *   calls itself for nothing but an event.
 * - A transaction that landed has no call that failed (the caller leaves
 *   out the transactions that did).
 *
 * How an event is tied to its instruction: the node lists each instruction
 * followed by the ones it called, in the order they ran (transactions.ts).
 * A DLMM Pro instruction of Bench's writes its event as its last call, and
 * nothing it calls can call Bench's program (the runtime refuses a program
 * called again by one it called, unless directly by itself). So **the first
 * instruction of Bench's program after a DLMM Pro instruction is its
 * event**, whether that instruction is the transaction's own or one another
 * program called, and however many there are in one transaction. Anything
 * else in that place, and the instruction wrote no event that can be read.
 *
 * Pure, and no server-only code.
 */

/**
 * Anchor's tag in front of an event that a program sends as a call to itself
 * (anchor-lang's `EVENT_IX_TAG_LE`, `e445a52e51cb9a1d`): the first 8 bytes
 * of sha256("anchor:event"), last byte first. The event's own discriminator
 * and its fields follow it.
 */
export const EVENT_CALL_TAG: ReadonlyUint8Array = new Uint8Array([
  0xe4, 0x45, 0xa5, 0x2e, 0x51, 0xcb, 0x9a, 0x1d,
]);

const EVENT_AUTHORITY_SEED = new TextEncoder().encode("__event_authority");
/** What the runtime puts after the seeds and the program when it hashes a program's address. */
const PROGRAM_DERIVED_MARKER = new TextEncoder().encode(
  "ProgramDerivedAddress"
);
/** Each program's event authority, once worked out. */
const eventAuthorities = new Map<Address, Address>();

/**
 * The address a program signs its events with: Anchor's
 * `["__event_authority"]` under it, the same address as
 * app/lib/dlmm/bench-addresses.ts's `findBenchEventAuthorityAddress` (the
 * test holds the two together). Worked out here without waiting, the way
 * the runtime does it: the hash of the seed, a bump from 255 down, the
 * program and a marker, taking the first that is no point of the curve.
 * The reader of a transaction answers without waiting, and Kit's derivation
 * waits for the platform's hash.
 */
export function eventAuthorityOf(programAddress: Address): Address {
  const known = eventAuthorities.get(programAddress);
  if (known) return known;
  const program = getAddressEncoder().encode(programAddress);
  for (let bump = 255; bump >= 0; bump--) {
    const found = getAddressDecoder().decode(
      sha256(
        Uint8Array.from([
          ...EVENT_AUTHORITY_SEED,
          bump,
          ...program,
          ...PROGRAM_DERIVED_MARKER,
        ])
      )
    );
    if (isOffCurveAddress(found)) {
      eventAuthorities.set(programAddress, found);
      return found;
    }
  }
  // Each try lands on the curve about half the time: 256 in a row don't.
  throw new Error("No event authority for this program");
}

const startsWithTag = (data: Uint8Array) =>
  data.length >= EVENT_CALL_TAG.length &&
  EVENT_CALL_TAG.every((byte, at) => data[at] === byte);

/**
 * The event the instruction at `at` wrote as a call of the program to
 * itself (see above): the bytes after the tag, the event's discriminator
 * first, if the first instruction of the program after `at` is that call,
 * naming exactly one account, the program's event authority. null if
 * anything else comes first, or nothing: then the instruction at `at` wrote
 * no event that can be read. Default: Bench's program.
 */
export function selfCallEventAt(
  instructions: readonly WatchInstruction[],
  at: number,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Uint8Array | null {
  for (let next = at + 1; next < instructions.length; next++) {
    const { programAddress: program, accounts, data } = instructions[next];
    if (program !== programAddress) continue;
    // The program's first instruction after the one at `at`: its event, or
    // no event at all. A later one is never looked at.
    if (
      accounts.length !== 1 ||
      accounts[0] !== eventAuthorityOf(programAddress) ||
      !startsWithTag(data)
    )
      return null;
    return data.slice(EVENT_CALL_TAG.length);
  }
  return null;
}
