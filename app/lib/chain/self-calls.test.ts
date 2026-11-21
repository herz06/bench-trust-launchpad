/**
 * self-calls.ts: the events Bench's program writes as a call to itself (its
 * DLMM Pro instructions'), and program-data.ts's `programCalledItself`,
 * which says the logs show such a call. On DLMM Pro instructions as the
 * real program called DLMM Pro for a recorded token
 * (app/lib/server/test-dlmm-actions.ts), on look-alikes of every part of
 * such a call, and on the logs of four DAMM v2 transactions recorded on
 * devnet. No network:
 *   bun test --conditions=react-server app/lib/chain/self-calls.test.ts
 */
import { describe, expect, test } from "bun:test";
import { sha256 } from "@noble/hashes/sha2.js";
import { getAddressDecoder, getProgramDerivedAddress } from "@solana/kit";
import fc from "fast-check";
import * as generated from "../../generated/bench";
import {
  BENCH_PROGRAM_ADDRESS,
  BenchInstruction,
  identifyBenchInstruction,
} from "../../generated/bench";
import * as generatedInstructions from "../../generated/bench/instructions";
import { findBenchEventAuthorityAddress } from "../dlmm/bench-addresses";
import {
  DLMM_EVENT_AUTHORITY_ADDRESS,
  DLMM_PRO_PROGRAM_ADDRESS,
  EVENT_TAG as DLMM_READERS_TAG,
} from "../dlmm/program";
import { DAMM_V2_PROGRAM_ADDRESS } from "../launch-addresses";
import { propertyOptions, propertyTimeout } from "../property-testing";
import recorded from "../server/program-logs.fixture.json";
import {
  ATTACKER,
  ATTACKERS_AUTHORITY,
  attacker,
  attackersSelfCall,
  dlmmNames,
  EVENT_TAG,
  landedCalls,
  ranDlmmClaim,
  ranDlmmCollect,
  ranDlmmPull,
  selfCall,
} from "../server/test-dlmm-actions";
import { programCalledItself } from "./program-data";
import {
  EVENT_CALL_TAG,
  eventAuthorityOf,
  selfCallEventAt,
} from "./self-calls";
import { truncated } from "./test-runtime";
import type { WatchInstruction } from "./transactions";

const names = await dlmmNames();
/** A build of Bench's program at another address, as on a local chain. */
const OTHER_PROGRAM = getAddressDecoder().decode(new Uint8Array(32).fill(5));
const otherNames = await dlmmNames(OTHER_PROGRAM);

const same = (a: ArrayLike<number>, b: ArrayLike<number>) =>
  expect([...Array.from(a)]).toEqual([...Array.from(b)]);

/** Where `instruction` is in `instructions`. */
const placeOf = (
  instructions: readonly WatchInstruction[],
  instruction: WatchInstruction
) => {
  const at = instructions.indexOf(instruction);
  if (at < 0) throw new Error("not in the list");
  return at;
};

describe("Anchor's tag in front of an event sent as a call", () => {
  test('the first 8 bytes of sha256("anchor:event"), last byte first: e445a52e51cb9a1d', () => {
    const hash = sha256(new TextEncoder().encode("anchor:event"));
    same(EVENT_CALL_TAG, [...hash.slice(0, 8)].reverse());
    expect(Buffer.from(Uint8Array.from(EVENT_CALL_TAG)).toString("hex")).toBe(
      "e445a52e51cb9a1d"
    );
    // The same as DLMM Pro's reader's, and the tests' own.
    same(EVENT_CALL_TAG, DLMM_READERS_TAG);
    same(EVENT_CALL_TAG, EVENT_TAG);
  });

  test("no Bench instruction discriminator in the generated client equals the event tag", () => {
    const tag = Buffer.from(Uint8Array.from(EVENT_CALL_TAG)).toString("hex");
    const hexOf = (value: unknown) =>
      Buffer.from(Uint8Array.from(value as ArrayLike<number>)).toString("hex");
    // Every instruction the generated client knows has its discriminator.
    const ofInstructions = Object.entries(generatedInstructions).filter(
      ([name]) => name.endsWith("_DISCRIMINATOR")
    );
    const instructionCount = Object.values(BenchInstruction).filter(
      (value) => typeof value === "number"
    ).length;
    expect(instructionCount).toBeGreaterThan(30);
    expect(ofInstructions).toHaveLength(instructionCount);
    for (const [name, value] of ofInstructions) {
      expect({ name, bytes: hexOf(value) }).not.toEqual({ name, bytes: tag });
      expect(hexOf(value)).toHaveLength(16);
    }
    // Nor does any other of the client's (accounts', events'), and the
    // client's own reader of an instruction knows none by it.
    for (const [name, value] of Object.entries(generated))
      if (name.endsWith("_DISCRIMINATOR"))
        expect({ name, bytes: hexOf(value) }).not.toEqual({ name, bytes: tag });
    expect(() =>
      identifyBenchInstruction(
        Uint8Array.from([...EVENT_CALL_TAG, ...new Uint8Array(64)])
      )
    ).toThrow();
  });
});

describe("the address a program signs its events with", () => {
  test("Bench's: the one bench-addresses.ts derives, and Anchor's [\"__event_authority\"] under the program", async () => {
    const [kits] = await getProgramDerivedAddress({
      programAddress: BENCH_PROGRAM_ADDRESS,
      seeds: [new TextEncoder().encode("__event_authority")],
    });
    expect(eventAuthorityOf(BENCH_PROGRAM_ADDRESS)).toBe(
      await findBenchEventAuthorityAddress()
    );
    expect(eventAuthorityOf(BENCH_PROGRAM_ADDRESS)).toBe(kits);
    expect(names.eventAuthority).toBe(kits);
    // Asked again: the same.
    expect(eventAuthorityOf(BENCH_PROGRAM_ADDRESS)).toBe(kits);
  });

  test("DLMM Pro's: the address its own events and the SDK's swap name", () => {
    expect(eventAuthorityOf(DLMM_PRO_PROGRAM_ADDRESS)).toBe(
      DLMM_EVENT_AUTHORITY_ADDRESS
    );
  });

  test(
    "any program's: what Kit derives, waiting for the platform's hash",
    async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.uint8Array({ minLength: 32, maxLength: 32 }),
          async (bytes) => {
            const program = getAddressDecoder().decode(bytes);
            const [kits] = await getProgramDerivedAddress({
              programAddress: program,
              seeds: [new TextEncoder().encode("__event_authority")],
            });
            expect(eventAuthorityOf(program)).toBe(kits);
          }
        ),
        propertyOptions(100)
      );
    },
    propertyTimeout(30_000)
  );
});

describe("the event an instruction wrote as a call of the program to itself", () => {
  const collect = ranDlmmCollect(names);
  const { instructions } = landedCalls([collect.call]);
  const at = placeOf(instructions, collect.instruction);

  test("the bytes after the tag, past DLMM Pro's own calls to itself and everything else the instruction called", () => {
    const found = selfCallEventAt(instructions, at);
    expect(found).not.toBeNull();
    same(found!, collect.eventBytes);
    // In between: the System Program, the Token program and DLMM Pro,
    // whose own events carry the same tag.
    const between = instructions.slice(at + 1, -1);
    expect(between.length).toBeGreaterThan(5);
    expect(
      between.some(
        (instruction) =>
          instruction.programAddress === DLMM_PRO_PROGRAM_ADDRESS &&
          EVENT_TAG.every((byte, i) => instruction.data[i] === byte)
      )
    ).toBe(true);
    expect(
      between.every(
        (instruction) => instruction.programAddress !== BENCH_PROGRAM_ADDRESS
      )
    ).toBe(true);
    // The default is Bench's program.
    expect(selfCallEventAt(instructions, at, BENCH_PROGRAM_ADDRESS)).toEqual(
      found
    );
  });

  test("each of the three, and several in one transaction: each its own, never a later one", () => {
    const runs = [
      ranDlmmPull(names),
      ranDlmmClaim(names),
      ranDlmmCollect(names, { feesClaimed: 500n, benchFees: 250n }),
      ranDlmmCollect(names),
    ];
    const listed = landedCalls(runs.map((run) => run.call)).instructions;
    for (const run of runs)
      same(
        selfCallEventAt(listed, placeOf(listed, run.instruction))!,
        run.eventBytes
      );
  });

  test("called by another program: the same", () => {
    const listed = landedCalls([attacker([collect.call])]).instructions;
    same(
      selfCallEventAt(listed, placeOf(listed, collect.instruction))!,
      collect.eventBytes
    );
  });

  test("the program's first instruction after it isn't such a call: nothing, even if one comes later", () => {
    // Without its call: the next instruction of Bench's is another
    // collection's, whose own event follows it.
    const without = ranDlmmCollect(names, { selfCall: null });
    const next = ranDlmmCollect(names, { feesClaimed: 900n, benchFees: 450n });
    const listed = landedCalls([without.call, next.call]).instructions;
    expect(selfCallEventAt(listed, placeOf(listed, without.instruction))).toBe(
      null
    );
    same(
      selfCallEventAt(listed, placeOf(listed, next.instruction))!,
      next.eventBytes
    );
    // Nothing of the program's after it at all.
    const alone = landedCalls([without.call]).instructions;
    expect(selfCallEventAt(alone, placeOf(alone, without.instruction))).toBe(
      null
    );
    // A place past the end.
    expect(selfCallEventAt(alone, alone.length)).toBe(null);
  });

  test("look-alikes in its place: other accounts, or no tag", () => {
    const bytes = collect.eventBytes;
    const authority = names.eventAuthority;
    const lookAlikes: WatchInstruction[] = [
      // Two accounts, the event authority among them.
      selfCall(names, bytes, [authority, authority]),
      selfCall(names, bytes, [authority, names.payer]),
      selfCall(names, bytes, [names.payer, authority]),
      // None.
      selfCall(names, bytes, []),
      // Another signer: the payer, the program itself, DLMM Pro's
      // authority, another build's.
      selfCall(names, bytes, [names.payer]),
      selfCall(names, bytes, [BENCH_PROGRAM_ADDRESS]),
      selfCall(names, bytes, [DLMM_EVENT_AUTHORITY_ADDRESS]),
      selfCall(names, bytes, [otherNames.eventAuthority]),
      // The event without the tag, the tag cut short, another tag.
      { ...selfCall(names, bytes), data: Uint8Array.from(bytes) },
      {
        ...selfCall(names, bytes),
        data: Uint8Array.from(EVENT_TAG.slice(0, 7)),
      },
      {
        ...selfCall(names, bytes),
        data: Uint8Array.from([...EVENT_TAG.slice(0, 7), 0x1e, ...bytes]),
      },
    ];
    for (const lookAlike of lookAlikes) {
      const run = ranDlmmCollect(names, { selfCall: lookAlike });
      const listed = landedCalls([run.call]).instructions;
      expect(selfCallEventAt(listed, placeOf(listed, run.instruction))).toBe(
        null
      );
    }
    // The tag alone: an event of no bytes, which reads as none.
    const empty = ranDlmmCollect(names, {
      selfCall: { ...selfCall(names, bytes), data: Uint8Array.from(EVENT_TAG) },
    });
    const listed = landedCalls([empty.call]).instructions;
    expect(selfCallEventAt(listed, placeOf(listed, empty.instruction))).toEqual(
      new Uint8Array(0)
    );
  });

  test("another program's call to itself, with the tag and an event of Bench's, isn't the program's: passed over", () => {
    const forged = ranDlmmCollect(names, { feesClaimed: 2n, benchFees: 1n });
    for (const before of [
      attackersSelfCall(forged.eventBytes),
      {
        instruction: {
          programAddress: DLMM_PRO_PROGRAM_ADDRESS,
          accounts: [DLMM_EVENT_AUTHORITY_ADDRESS],
          data: Uint8Array.from([...EVENT_TAG, ...forged.eventBytes]),
        },
        body: [],
      },
    ]) {
      // Right after the collection, before its own event: as if the
      // collection had called them.
      const run = ranDlmmCollect(names);
      const body = [...run.call.body];
      body.splice(body.length - 1, 0, before);
      const listed = landedCalls([{ ...run.call, body }]).instructions;
      same(
        selfCallEventAt(listed, placeOf(listed, run.instruction))!,
        run.eventBytes
      );
      // And with none of the program's own after it: nothing.
      const without = ranDlmmCollect(names, { selfCall: null });
      const alone = landedCalls([
        { ...without.call, body: [...without.call.body, before] },
      ]).instructions;
      expect(
        selfCallEventAt(alone, placeOf(alone, without.instruction))
      ).toBeNull();
    }
    expect(ATTACKERS_AUTHORITY).not.toBe(names.eventAuthority);
  });

  test("a build of the program at another address: its own event authority, and only its own calls", () => {
    const run = ranDlmmCollect(otherNames);
    const listed = landedCalls([run.call]).instructions;
    const at = placeOf(listed, run.instruction);
    same(selfCallEventAt(listed, at, OTHER_PROGRAM)!, run.eventBytes);
    expect(selfCallEventAt(listed, at)).toBeNull();
    // Bench's own event authority in that build's call is another signer.
    const wrong = ranDlmmCollect(otherNames, {
      selfCall: selfCall(otherNames, run.eventBytes, [names.eventAuthority]),
    });
    const wrongListed = landedCalls([wrong.call]).instructions;
    expect(
      selfCallEventAt(
        wrongListed,
        placeOf(wrongListed, wrong.instruction),
        OTHER_PROGRAM
      )
    ).toBeNull();
  });
});

describe("whether the logs show the program calling itself", () => {
  test("Bench's DLMM Pro instructions: yes, the transaction's own and one another program called", () => {
    for (const run of [
      ranDlmmPull(names),
      ranDlmmClaim(names),
      ranDlmmCollect(names),
    ]) {
      expect(programCalledItself(landedCalls([run.call]).logMessages)).toBe(
        true
      );
      expect(
        programCalledItself(landedCalls([attacker([run.call])]).logMessages)
      ).toBe(true);
    }
  });

  test("DAMM v2 transactions recorded on devnet: no; DAMM v2 calls itself there, Bench doesn't", () => {
    for (const { logMessages } of [
      recorded.pull,
      recorded.claim,
      recorded.collection,
      recorded.restart,
    ]) {
      expect(programCalledItself(logMessages)).toBe(false);
      expect(programCalledItself(logMessages, BENCH_PROGRAM_ADDRESS)).toBe(
        false
      );
    }
    // The pull's logs show DAMM v2 calling itself for its events.
    expect(
      programCalledItself(recorded.pull.logMessages, DAMM_V2_PROGRAM_ADDRESS)
    ).toBe(true);
  });

  test("only a frame of the program opened directly inside its own counts: logs whose depths don't add up are read no further", () => {
    const B = BENCH_PROGRAM_ADDRESS;
    expect(
      programCalledItself([
        `Program ${B} invoke [1]`,
        `Program ${B} invoke [2]`,
        `Program ${B} success`,
        `Program ${B} success`,
      ])
    ).toBe(true);
    // A depth that skips one: not what the runtime writes.
    expect(
      programCalledItself([
        `Program ${B} invoke [1]`,
        `Program ${B} invoke [3]`,
        `Program ${B} success`,
        `Program ${B} success`,
      ])
    ).toBe(false);
  });

  test("another program calling itself is that program's, not Bench's", () => {
    const run = ranDlmmCollect(names, { selfCall: null });
    const { logMessages } = landedCalls([run.call]);
    // DLMM Pro's own events, and nothing of Bench's.
    expect(programCalledItself(logMessages)).toBe(false);
    expect(programCalledItself(logMessages, DLMM_PRO_PROGRAM_ADDRESS)).toBe(
      true
    );
    // The attacker's own call to itself.
    const attackers = landedCalls([
      attacker([attackersSelfCall(run.eventBytes)]),
    ]).logMessages;
    expect(programCalledItself(attackers)).toBe(false);
    expect(programCalledItself(attackers, ATTACKER)).toBe(true);
  });

  test("Bench's program twice in a row, or called by another program inside its own frame: no", () => {
    const first = ranDlmmCollect(names, { selfCall: null });
    const second = ranDlmmClaim(names, { selfCall: null });
    expect(
      programCalledItself(landedCalls([first.call, second.call]).logMessages)
    ).toBe(false);
    // Bench, then a program it called, which calls Bench: the runtime
    // refuses that, and it isn't a call of Bench to itself either.
    const logs = [
      `Program ${BENCH_PROGRAM_ADDRESS} invoke [1]`,
      `Program ${ATTACKER} invoke [2]`,
      `Program ${BENCH_PROGRAM_ADDRESS} invoke [3]`,
      `Program ${BENCH_PROGRAM_ADDRESS} success`,
      `Program ${ATTACKER} success`,
      `Program ${BENCH_PROGRAM_ADDRESS} success`,
    ];
    expect(programCalledItself(logs)).toBe(false);
  });

  test("look-alike lines a program writes itself: no", () => {
    // Inside Bench's own frame too: a program's own lines start with
    // `Program log: `, whatever follows.
    const run = ranDlmmCollect(names, { selfCall: null });
    expect(
      programCalledItself(
        landedCalls([
          attacker([
            `Program log: Program ${BENCH_PROGRAM_ADDRESS} invoke [2]`,
            `Program log: Program ${BENCH_PROGRAM_ADDRESS} invoke [3]`,
            {
              ...run.call,
              body: [
                ...run.call.body,
                `Program log: Program ${BENCH_PROGRAM_ADDRESS} invoke [3]`,
              ],
            },
          ]),
        ]).logMessages
      )
    ).toBe(false);
  });

  test("read as far as the frames add up: cut off before the call, or broken before it, no; after it, yes", () => {
    const run = ranDlmmCollect(names);
    const { logMessages } = landedCalls([run.call]);
    const call = logMessages.indexOf(
      `Program ${BENCH_PROGRAM_ADDRESS} invoke [2]`
    );
    expect(call).toBeGreaterThan(0);
    expect(programCalledItself(truncated(logMessages, call))).toBe(false);
    expect(programCalledItself(truncated(logMessages, call + 1))).toBe(true);
    // A depth that skips, a close without its open, a failed frame: the
    // rest isn't read.
    for (const broken of [
      `Program ${ATTACKER} invoke [5]`,
      `Program ${ATTACKER} success`,
      `Program ${ATTACKER} failed: custom program error: 0x1`,
    ]) {
      const logs = [...logMessages];
      logs.splice(call, 0, broken);
      expect(programCalledItself(logs)).toBe(false);
    }
    expect(programCalledItself([])).toBe(false);
  });
});
