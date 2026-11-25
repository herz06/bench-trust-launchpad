/**
 * program-actions.ts on DLMM Pro: what Bench's program did for a token where
 * its instructions write their events as a call of the program to itself
 * (app/lib/chain/self-calls.ts). The instructions are the generated
 * client's, each with what the real program called on DLMM Pro for a
 * recorded token, and its call to itself last (test-dlmm-actions.ts).
 * What must hold (docs/dlmm-pro.md; the plan of parts 7 to 9, "The record
 * of what the program did"):
 * - a DLMM Pro instruction's amounts are its own call's event, whether the
 *   logs are whole, cut off, missing or full of look-alikes, and never
 *   anything in the logs;
 * - anything else where that call should be: no event, and the transaction
 *   is unreadable; a later call of the program's is never taken;
 * - a node that gives no instructions, with logs that show the program
 *   calling itself: unreadable, not "nothing ran";
 * - DAMM v2's instructions read as they always have, next to them too.
 * No network:
 *   bun test --conditions=react-server app/lib/server/program-actions.dlmm.test.ts
 */
import "./test-env";
import { describe, expect, test } from "bun:test";
import { getAddressDecoder, type Address } from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  getDlmmPoolCreatedEventEncoder,
  getFeesClaimedEventEncoder,
  getFeesCollectedEventEncoder,
  getLaunchedEventEncoder,
  getPaidOutEventEncoder,
  getPulledEventEncoder,
  parseDlmmClaimFeesInstruction,
  parseDlmmCollectFeesInstruction,
  parseDlmmWithdrawAllInstruction,
} from "../../generated/bench";
import { instructionsOf, truncated, type Call } from "../chain/test-runtime";
import {
  CLAIM_ACCOUNTS,
  COLLECT_ACCOUNTS,
  PULL_ACCOUNTS,
} from "../dlmm/test-instructions";
import {
  benchEventsOf,
  benchInstructionsAt,
  benchInstructionsFor,
  collectionAmounts,
  readBenchActions,
} from "./program-actions";
import { decodeBenchEvent, readBenchEvents } from "./program-logs";
import {
  address,
  eventLine,
  ranClaim,
  ranCollect,
  ranOther,
  ranPull,
  ranReseed,
} from "./test-bench-actions";
import {
  ATTACKER,
  attacker,
  attackersSelfCall,
  asCall,
  dlmmNames,
  EVENT_TAG,
  landedCalls,
  ranDlmmClaim,
  ranDlmmCollect,
  ranDlmmPull,
  selfCall,
  type DlmmRan,
} from "./test-dlmm-actions";
import type {
  BenchAction,
  BenchActions,
  WatchInstruction,
} from "./token-events-types";

const names = await dlmmNames();
/** The recorded token the runs name by default. */
const MINT = names.mint;
const OTHER_MINT = address(2);
/** A build of Bench's program at another address, as on a local chain. */
const OTHER_PROGRAM = getAddressDecoder().decode(new Uint8Array(32).fill(5));
const otherNames = await dlmmNames(OTHER_PROGRAM);

type Transaction = {
  logMessages: readonly string[] | null;
  instructions: readonly WatchInstruction[] | null;
};

const read = (transaction: Transaction, mint: Address = MINT) =>
  readBenchActions(transaction, { mint });

/** What a run is reported as with its own event. */
const withEvent = (run: { kind: DlmmRan["kind"]; event: DlmmRan["event"] }) =>
  ({ kind: run.kind, event: run.event }) satisfies BenchAction;
/** And without it. */
const without = (run: { kind: DlmmRan["kind"] }): BenchAction => ({
  kind: run.kind,
  event: null,
});

/** The three, as one owner's pull, claim and Bench's collection. */
const pull = ranDlmmPull(names, { pulls: 3, paid: 4_245_343_629n });
const claim = ranDlmmClaim(names, { paid: 77_777n });
const collect = ranDlmmCollect(names, {
  feesClaimed: 120_011n,
  benchFees: 60_005n,
});
const three = [pull, claim, collect];
const whole = landedCalls(three.map((run) => run.call));
const allThree: BenchActions = {
  actions: three.map(withEvent),
  unreadable: false,
};

/** Where `instruction` stands in `instructions`. */
const placeOf = (
  instructions: readonly WatchInstruction[],
  instruction: WatchInstruction
) => instructions.indexOf(instruction);

/** Bench's payout as a call: another of its instructions, naming the token, and none of the three. */
const payout = (mint: Address): Call => ({
  instruction: ranOther({ mint }).instruction,
  body: ["Program log: Instruction: Payout"],
});

/** A run's call with `extra` written or called inside its own frame, before its call to itself. */
const withInside = (run: DlmmRan, ...extra: (string | Call)[]): Call => {
  const body = [...run.call.body];
  body.splice(run.selfCall ? body.length - 1 : body.length, 0, ...extra);
  return { ...run.call, body };
};

describe("which instructions ran for a token: DLMM Pro's three", () => {
  test("each of the three, as its kind, in the order they ran, next to DAMM v2's; another token's and Bench's calls to itself are passed over", () => {
    const parts = [
      pull.call,
      asCall(ranCollect({ mint: MINT })),
      ranDlmmCollect(names, { mint: OTHER_MINT }).call,
      claim.call,
      asCall(ranOther({ mint: MINT })),
      collect.call,
    ];
    const { instructions } = landedCalls(parts);
    expect(benchInstructionsFor(instructions, MINT)).toEqual([
      "pulled",
      "fees_collected",
      "fees_claimed",
      "fees_collected",
    ]);
    expect(benchInstructionsFor(instructions, OTHER_MINT)).toEqual([
      "fees_collected",
    ]);
    const at = benchInstructionsAt(instructions, MINT);
    expect(at.map(({ at }) => instructions[at])).toEqual([
      pull.instruction,
      parts[1].instruction,
      claim.instruction,
      collect.instruction,
    ]);
    // None of the program's calls to itself is one of the seven.
    const selfCalls = instructions.filter((instruction) =>
      EVENT_TAG.every((byte, i) => instruction.data[i] === byte)
    );
    expect(selfCalls.length).toBeGreaterThan(4);
    expect(benchInstructionsAt(selfCalls, MINT)).toEqual([]);
  });

  test("the mint is where the generated client puts it, and where the program's account lists have it", () => {
    const metas = (instruction: WatchInstruction) => ({
      programAddress: instruction.programAddress,
      accounts: instruction.accounts.map((account) => ({
        address: account,
        role: 0,
      })),
      data: instruction.data,
    });
    expect(
      parseDlmmWithdrawAllInstruction(metas(pull.instruction)).accounts.mint
        .address
    ).toBe(MINT);
    expect(
      parseDlmmClaimFeesInstruction(metas(claim.instruction)).accounts.mint
        .address
    ).toBe(MINT);
    expect(
      parseDlmmCollectFeesInstruction(metas(collect.instruction)).accounts.mint
        .address
    ).toBe(MINT);
    // The lists written out by hand from the program's account structs.
    const mintAt = (list: readonly (readonly [string, string])[]) =>
      list.findIndex(([name]) => name === "mint");
    expect(pull.instruction.accounts[mintAt(PULL_ACCOUNTS)]).toBe(MINT);
    expect(claim.instruction.accounts[mintAt(CLAIM_ACCOUNTS)]).toBe(MINT);
    expect(collect.instruction.accounts[mintAt(COLLECT_ACCOUNTS)]).toBe(MINT);
    expect(
      [PULL_ACCOUNTS, CLAIM_ACCOUNTS, COLLECT_ACCOUNTS].map(mintAt)
    ).toEqual([7, 5, 4]);
  });

  test("the three, in the order they ran, each at its place; another token's, Bench's other instructions and its calls to itself are passed over", () => {
    const parts = [
      pull.call,
      ranDlmmCollect(names, { mint: OTHER_MINT }).call,
      payout(MINT),
      claim.call,
      collect.call,
    ];
    const { instructions } = landedCalls(parts);
    expect(benchInstructionsFor(instructions, MINT)).toEqual([
      "pulled",
      "fees_claimed",
      "fees_collected",
    ]);
    expect(benchInstructionsFor(instructions, OTHER_MINT)).toEqual([
      "fees_collected",
    ]);
    expect(benchInstructionsFor(instructions, address(9))).toEqual([]);
    // Each at its place, where what each instruction called is listed too.
    const startOf = (part: number) =>
      parts
        .slice(0, part)
        .reduce((sum, call) => sum + instructionsOf([call]).length, 0);
    expect(benchInstructionsAt(instructions, MINT)).toEqual([
      { kind: "pulled", at: startOf(0) },
      { kind: "fees_claimed", at: startOf(3) },
      { kind: "fees_collected", at: startOf(4) },
    ]);
    expect(benchInstructionsAt(instructions, OTHER_MINT)).toEqual([
      { kind: "fees_collected", at: startOf(1) },
    ]);
    expect(
      benchInstructionsAt(instructions, MINT).map(({ at }) => instructions[at])
    ).toEqual([pull.instruction, claim.instruction, collect.instruction]);
    // The program's four calls to itself are none of the three.
    const selfCalls = instructions.filter(
      (instruction) =>
        instruction.programAddress === BENCH_PROGRAM_ADDRESS &&
        EVENT_TAG.every((byte, i) => instruction.data[i] === byte)
    );
    expect(selfCalls).toHaveLength(4);
    expect(benchInstructionsAt(selfCalls, MINT)).toEqual([]);
  });

  test("an instruction too short to be one of the three, or to name a mint, is passed over", () => {
    const { instruction } = collect;
    expect(
      benchInstructionsFor(
        [
          { ...instruction, data: instruction.data.slice(0, 7) },
          { ...instruction, data: new Uint8Array(0) },
          // Its accounts up to the mint's place, which is the fifth.
          { ...instruction, accounts: instruction.accounts.slice(0, 4) },
        ],
        MINT
      )
    ).toEqual([]);
    expect(benchInstructionsFor([instruction], MINT)).toEqual([
      "fees_collected",
    ]);
  });

  test("the same bytes sent to another program are not Bench's, unless that address is the program's", () => {
    const sent = { ...collect.instruction, programAddress: ATTACKER };
    expect(benchInstructionsFor([sent], MINT)).toEqual([]);
    expect(benchInstructionsFor([sent], MINT, ATTACKER)).toEqual([
      "fees_collected",
    ]);
    expect(benchInstructionsAt([sent], MINT, ATTACKER)).toEqual([
      { kind: "fees_collected", at: 0 },
    ]);
  });
});

describe("one of the four events from its bytes (decodeBenchEvent)", () => {
  const events = [pull, claim, collect].map((run) => run.eventBytes);

  test("as the logs' reader reads the same bytes from an event line", () => {
    for (const bytes of events) {
      const fromLogs = readBenchEvents([
        `Program ${BENCH_PROGRAM_ADDRESS} invoke [1]`,
        eventLine(bytes),
        `Program ${BENCH_PROGRAM_ADDRESS} success`,
      ]);
      expect(fromLogs.events).toHaveLength(1);
      expect(decodeBenchEvent(bytes)).toEqual(fromLogs.events[0]);
    }
    expect(decodeBenchEvent(collect.eventBytes)).toEqual(collect.event);
  });

  test("Bench's other events, and anything else: none", () => {
    const others = [
      getLaunchedEventEncoder().encode({
        mint: MINT,
        pool: MINT,
        position: MINT,
        presaleTotal: 1n,
        tokensBought: 2n,
        liquidity: 3n,
        anchorLiquidity: 4n,
      }),
      getDlmmPoolCreatedEventEncoder().encode({
        mint: MINT,
        pool: MINT,
        position: MINT,
        tickSpacing: 1,
        floorTick: 2,
        topTick: 3,
        floorSqrtPrice: 4n,
      }),
      getPaidOutEventEncoder().encode({
        mint: MINT,
        depositor: MINT,
        deposit: 5n,
        tokens: 7n,
      }),
      new Uint8Array(0),
      Uint8Array.from(EVENT_TAG),
    ];
    for (const bytes of others)
      expect(decodeBenchEvent(Uint8Array.from(bytes))).toBeNull();
  });

  test("one of the four a byte short or a byte long: another shape than this client knows, none", () => {
    for (const bytes of events) {
      expect(decodeBenchEvent(bytes.slice(0, -1))).toBeNull();
      expect(decodeBenchEvent(Uint8Array.from([...bytes, 0]))).toBeNull();
    }
  });
});

describe("what Bench's program did: DLMM Pro's instructions", () => {
  test("each with its own call's event, in the order they ran", () => {
    expect(read(whole)).toEqual(allThree);
    expect(read(whole).actions[0].event).toMatchObject({
      kind: "pulled",
      pulls: 3,
      paid: 4_245_343_629n,
      restartPending: false,
    });
    // Bench's other instructions among them change nothing.
    expect(
      read(
        landedCalls([
          payout(MINT),
          pull.call,
          payout(MINT),
          claim.call,
          collect.call,
        ])
      )
    ).toEqual(allThree);
  });

  test("a collection's amounts are its own call's event's, whatever its transfers say: they are never read for amounts", () => {
    // Its transfers move 900 and 450; its call to itself says the
    // collection's own amounts.
    const odd = ranDlmmCollect(names, {
      feesClaimed: 900n,
      benchFees: 450n,
      selfCall: collect.selfCall,
    });
    const transaction = landedCalls([odd.call]);
    expect(collectionAmounts(transaction.instructions, 0)).toBeNull();
    expect(read(transaction)).toEqual({
      actions: [withEvent(collect)],
      unreadable: false,
    });
    // Its logs cut off, or none: the same.
    for (const logMessages of [truncated(transaction.logMessages, 3), null])
      expect(read({ ...transaction, logMessages })).toEqual({
        actions: [withEvent(collect)],
        unreadable: false,
      });
  });

  test("logs cut off anywhere, missing, or filled by somebody's program before: the same events, readable", () => {
    const { logMessages, instructions } = whole;
    for (let kept = 0; kept <= logMessages.length; kept += 7)
      expect(
        read({ logMessages: truncated(logMessages, kept), instructions })
      ).toEqual(allThree);
    expect(read({ logMessages: null, instructions })).toEqual(allThree);
    // 10,000 bytes used up before Bench's first frame opens.
    const filler = `Program log: ${"x".repeat(900)}`;
    expect(
      read({
        logMessages: [
          `Program ${ATTACKER} invoke [1]`,
          ...Array.from({ length: 10 }, () => filler),
          "Log truncated",
        ],
        instructions: [
          { programAddress: ATTACKER, accounts: [], data: Uint8Array.of(1) },
          ...instructions,
        ],
      })
    ).toEqual(allThree);
  });

  test("look-alikes an attacker's program writes around them, events of other amounts among them: never taken", () => {
    const fake = ranDlmmCollect(names, { feesClaimed: 2n, benchFees: 1n });
    const fakePull = ranDlmmPull(names, { paid: 1n, pulls: 99 });
    const transaction = landedCalls([
      attacker([
        eventLine(fake.eventBytes),
        eventLine(fakePull.eventBytes),
        attackersSelfCall(fake.eventBytes),
        `Program log: Program ${BENCH_PROGRAM_ADDRESS} invoke [2]`,
        "Program log: Log truncated",
      ]),
      pull.call,
      attacker([attackersSelfCall(fakePull.eventBytes)]),
      claim.call,
      collect.call,
      attacker([
        eventLine(fake.eventBytes),
        attackersSelfCall(fake.eventBytes),
      ]),
    ]);
    expect(read(transaction)).toEqual(allThree);
  });

  test("a collection another program called, with look-alikes before and after it: its own event", () => {
    const fake = ranDlmmCollect(names, { feesClaimed: 2n, benchFees: 1n });
    const transaction = landedCalls([
      attacker([
        eventLine(fake.eventBytes),
        attackersSelfCall(fake.eventBytes),
        collect.call,
        attackersSelfCall(fake.eventBytes),
        eventLine(fake.eventBytes),
      ]),
    ]);
    expect(read(transaction)).toEqual({
      actions: [withEvent(collect)],
      unreadable: false,
    });
    // Its logs cut off inside it, or none.
    for (const logMessages of [truncated(transaction.logMessages, 10), null])
      expect(read({ ...transaction, logMessages })).toEqual({
        actions: [withEvent(collect)],
        unreadable: false,
      });
  });

  test("a node's list without the calls inside its instructions, where whole logs show the program calling itself: looked at, never read as nothing having run", () => {
    const transaction = landedCalls([attacker([collect.call])]);
    // Only the transaction's own instruction: the attacker's program, which
    // called the collection.
    const ownOnly = transaction.instructions!.slice(0, 1);
    expect(ownOnly[0].programAddress).not.toBe(BENCH_PROGRAM_ADDRESS);
    expect(read({ ...transaction, instructions: ownOnly })).toEqual({
      actions: [],
      unreadable: true,
    });
  });

  test("an event of the program's own in the logs, as a DLMM Pro instruction never writes one: the amounts still the call's, and unreadable", () => {
    // Inside the collection's own frame: as if the program had logged an
    // event of other amounts there. No DAMM v2 instruction accounts for it.
    const fake = ranDlmmCollect(names, { feesClaimed: 2n, benchFees: 1n });
    const transaction = landedCalls([
      withInside(collect, eventLine(fake.eventBytes)),
    ]);
    expect(read(transaction)).toEqual({
      actions: [withEvent(collect)],
      unreadable: true,
    });
    // Logs cut off right after that line: unreadable all the same.
    const line = transaction.logMessages.indexOf(eventLine(fake.eventBytes));
    expect(line).toBeGreaterThan(0);
    expect(
      read({
        ...transaction,
        logMessages: truncated(transaction.logMessages, line + 1),
      })
    ).toEqual({ actions: [withEvent(collect)], unreadable: true });
    // The same logs with no instruction of the token at all.
    expect(
      read({ logMessages: transaction.logMessages, instructions: [] })
    ).toEqual({ actions: [], unreadable: true });
  });

  describe("anything else where its call to itself should be: no event, and unreadable", () => {
    const fake = ranDlmmCollect(names, { feesClaimed: 2n, benchFees: 1n });
    /** Its call with `data` after the tag, in the event authority's name. */
    const carrying = (bytes: ArrayLike<number>) =>
      selfCall(names, Uint8Array.from(bytes));
    const cases: [string, (run: DlmmRan) => WatchInstruction | null][] = [
      ["nothing", () => null],
      [
        "two accounts",
        (run) =>
          selfCall(names, run.eventBytes, [
            names.eventAuthority,
            names.eventAuthority,
          ]),
      ],
      [
        "another signer: the payer",
        (run) => selfCall(names, run.eventBytes, [names.payer]),
      ],
      [
        "another signer: another build's event authority",
        (run) => selfCall(names, run.eventBytes, [otherNames.eventAuthority]),
      ],
      [
        "no tag",
        (run) => ({
          ...selfCall(names, run.eventBytes),
          data: Uint8Array.from(run.eventBytes),
        }),
      ],
      [
        "an event of another kind",
        (run) =>
          carrying(
            run.kind === "fees_claimed" ? fake.eventBytes : claim.eventBytes
          ),
      ],
      [
        "an event of another token",
        (run) =>
          carrying(
            {
              pulled: ranDlmmPull(names, { mint: OTHER_MINT }),
              fees_claimed: ranDlmmClaim(names, { mint: OTHER_MINT }),
              fees_collected: ranDlmmCollect(names, { mint: OTHER_MINT }),
            }[run.kind].eventBytes
          ),
      ],
      ["an event cut short", (run) => carrying(run.eventBytes.slice(0, -1))],
      ["an event a byte long", (run) => carrying([...run.eventBytes, 0])],
      [
        "another of Bench's events",
        () =>
          carrying(
            getPaidOutEventEncoder().encode({
              mint: MINT,
              depositor: MINT,
              deposit: 1n,
              tokens: 1n,
            })
          ),
      ],
    ];
    for (const [what, replace] of cases)
      test(what, () => {
        for (const run of three) {
          const bad = {
            pulled: ranDlmmPull,
            fees_claimed: ranDlmmClaim,
            fees_collected: ranDlmmCollect,
          }[run.kind](names, { selfCall: replace(run) });
          const transaction = landedCalls(
            three.map((one) => (one === run ? bad.call : one.call))
          );
          expect(read(transaction)).toEqual({
            actions: three.map((one) =>
              one === run ? without(run) : withEvent(one)
            ),
            unreadable: true,
          });
        }
      });
  });

  test("a later call of the program's is never taken: the second collection's event isn't the first's", () => {
    // The same token, kind and program: only its place tells whose it is.
    const first = ranDlmmCollect(names, { selfCall: null });
    const second = ranDlmmCollect(names, {
      feesClaimed: 900n,
      benchFees: 450n,
    });
    expect(read(landedCalls([first.call, second.call]))).toEqual({
      actions: [without(first), withEvent(second)],
      unreadable: true,
    });
    // With another of Bench's instructions, or another program's, between.
    for (const between of [
      asCall(ranOther({ mint: MINT })),
      attacker([attackersSelfCall(second.eventBytes)]),
    ])
      expect(read(landedCalls([first.call, between, second.call]))).toEqual({
        actions: [without(first), withEvent(second)],
        unreadable: true,
      });
  });

  test("two tokens' instructions in one transaction: each token reads its own", () => {
    const other = ranDlmmCollect(names, {
      mint: OTHER_MINT,
      feesClaimed: 500n,
      benchFees: 250n,
    });
    const transaction = landedCalls([collect.call, other.call, claim.call]);
    expect(read(transaction)).toEqual({
      actions: [withEvent(collect), withEvent(claim)],
      unreadable: false,
    });
    expect(read(transaction, OTHER_MINT)).toEqual({
      actions: [withEvent(other)],
      unreadable: false,
    });
    expect(read(transaction, address(9))).toEqual({
      actions: [],
      unreadable: false,
    });
  });

  test("a transaction that only names the token, with the program's event bytes in another program's call to itself: nothing", () => {
    const stranger: Call = {
      instruction: {
        programAddress: ATTACKER,
        accounts: [MINT],
        data: collect.instruction.data,
      },
      body: [
        attackersSelfCall(collect.eventBytes),
        eventLine(collect.eventBytes),
      ],
    };
    expect(read(landedCalls([stranger]))).toEqual({
      actions: [],
      unreadable: false,
    });
    // Its logs cut off, or none.
    const { instructions } = landedCalls([stranger]);
    for (const logMessages of [
      [`Program ${ATTACKER} invoke [1]`, "Log truncated"],
      null,
    ])
      expect(read({ logMessages, instructions })).toEqual({
        actions: [],
        unreadable: false,
      });
    // Nor do what a collection calls and its call to itself make a
    // collection, without the collection.
    expect(
      read({
        logMessages: ["Log truncated"],
        instructions: [
          stranger.instruction,
          ...instructionsOf([collect.call]).slice(1),
        ],
      })
    ).toEqual({ actions: [], unreadable: false });
  });

  test("a build of the program at another address is read as that, with its own event authority", () => {
    const run = ranDlmmCollect(otherNames);
    const transaction = landedCalls([run.call]);
    expect(read(transaction)).toEqual({ actions: [], unreadable: false });
    expect(
      readBenchActions(transaction, {
        mint: MINT,
        programAddress: OTHER_PROGRAM,
      })
    ).toEqual({ actions: [withEvent(run)], unreadable: false });
  });
});

describe("DLMM Pro's next to DAMM v2's in one transaction", () => {
  const dammParts = [
    ranClaim({ mint: MINT }),
    ranCollect({ mint: MINT }),
    ranReseed({ mint: MINT }),
    ranPull({ mint: MINT, pulls: 2 }),
  ];
  const alone = landedCalls(dammParts.map(asCall));
  const mixed = landedCalls([
    asCall(dammParts[0]),
    pull.call,
    asCall(dammParts[1]),
    claim.call,
    asCall(dammParts[2]),
    collect.call,
    asCall(dammParts[3]),
  ]);

  /** The DAMM v2 actions of a reading of `instructions`: those of instructions that aren't DLMM Pro's. */
  const dammOf = (
    reading: BenchActions,
    instructions: readonly WatchInstruction[] = mixed.instructions
  ) => {
    const ran = benchInstructionsAt(instructions, MINT).map(
      ({ at }) => instructions[at]
    );
    return reading.actions.filter(
      (_, at) => !three.some((run) => run.instruction === ran[at])
    );
  };

  test("whole logs: DAMM v2's with their log events, exactly as without DLMM Pro's, and DLMM Pro's with their calls' events", () => {
    const reading = read(mixed);
    expect(reading.unreadable).toBe(false);
    expect(dammOf(reading)).toEqual(read(alone).actions);
    expect(read(alone).actions.every((action) => action.event)).toBe(true);
    expect(reading.actions.map(({ kind }) => kind)).toEqual([
      "fees_claimed",
      "pulled",
      "fees_collected",
      "fees_claimed",
      "reseeded",
      "fees_collected",
      "pulled",
    ]);
    expect(reading.actions.filter((_, at) => at % 2 === 1)).toEqual(
      three.map(withEvent)
    );
  });

  test("logs cut off or missing: DAMM v2's as without DLMM Pro's (only a collection keeps its transfers' amounts), DLMM Pro's with their events", () => {
    for (const logMessages of [
      truncated(mixed.logMessages, 3),
      truncated(mixed.logMessages, mixed.logMessages.length - 5),
      null,
    ]) {
      const reading = read({ ...mixed, logMessages });
      expect(reading.unreadable).toBe(false);
      expect(dammOf(reading)).toEqual(
        read({ ...alone, logMessages: null }).actions
      );
      expect(reading.actions.filter((_, at) => at % 2 === 1)).toEqual(
        three.map(withEvent)
      );
    }
  });

  test("whole logs that say something else than DAMM v2's instructions: unreadable as without DLMM Pro's, and DLMM Pro's still with their events", () => {
    // The claim's event line a second time, inside the claim's own frame.
    const [, , claimsEvent] = dammParts[0].logs;
    expect(claimsEvent.startsWith("Program data: ")).toBe(true);
    const once = asCall(dammParts[0]);
    const twice = { ...once, body: [...once.body, claimsEvent] };
    const transaction = landedCalls([
      twice,
      pull.call,
      asCall(dammParts[1]),
      claim.call,
      asCall(dammParts[2]),
      collect.call,
      asCall(dammParts[3]),
    ]);
    const reading = read(transaction);
    const aloneReading = read(
      landedCalls([twice, ...dammParts.slice(1).map(asCall)])
    );
    expect(aloneReading.unreadable).toBe(true);
    expect(reading.unreadable).toBe(true);
    expect(dammOf(reading, transaction.instructions)).toEqual(
      aloneReading.actions
    );
    expect(reading.actions.filter((_, at) => at % 2 === 1)).toEqual(
      three.map(withEvent)
    );
  });

  test("a DAMM v2 collection's transfers end at Bench's next instruction, a DLMM Pro one's own; a DLMM Pro collection has no transfer amounts", () => {
    const damm = ranCollect({ mint: MINT });
    const { instructions } = landedCalls([asCall(damm), collect.call]);
    expect(collectionAmounts(instructions, 0)).toEqual({
      feesClaimed: 120_010n,
      benchFees: 60_005n,
      kept: 60_005n,
    });
    const at = placeOf(instructions, collect.instruction);
    expect(collectionAmounts(instructions, at)).toBeNull();
  });
});

describe("a node that gives no instructions", () => {
  test("whole logs that show the program calling itself: unreadable, whichever token's instruction it was", () => {
    for (const run of [...three, ranDlmmCollect(names, { mint: OTHER_MINT })])
      expect(
        read({
          logMessages: landedCalls([run.call]).logMessages,
          instructions: null,
        })
      ).toEqual({ actions: [], unreadable: true });
    // Called by another program too.
    expect(
      read({
        logMessages: landedCalls([attacker([collect.call])]).logMessages,
        instructions: null,
      })
    ).toEqual({ actions: [], unreadable: true });
  });

  test("whole logs of DAMM v2's instructions of other tokens, and another program's calls to itself: nothing ran, as before", () => {
    for (const calls of [
      [
        asCall(ranCollect({ mint: OTHER_MINT })),
        asCall(ranOther({ mint: MINT })),
      ],
      [attacker([attackersSelfCall(collect.eventBytes)])],
      // DLMM Pro's own calls to itself, inside an instruction of Bench's
      // without its own.
      [ranDlmmCollect(names, { mint: OTHER_MINT, selfCall: null }).call],
    ])
      expect(
        read({
          logMessages: landedCalls(calls).logMessages,
          instructions: null,
        })
      ).toEqual({ actions: [], unreadable: false });
  });
});

describe("a node that gives no instructions, DLMM Pro's alone", () => {
  test("whole logs of Bench's other instructions, another program's calls to itself, and DLMM Pro's own: nothing ran", () => {
    for (const calls of [
      [payout(MINT), payout(OTHER_MINT)],
      [attacker([attackersSelfCall(collect.eventBytes)])],
      // DLMM Pro's own calls to itself, inside an instruction of Bench's
      // without its own.
      [ranDlmmCollect(names, { mint: OTHER_MINT, selfCall: null }).call],
    ])
      expect(
        read({
          logMessages: landedCalls(calls).logMessages,
          instructions: null,
        })
      ).toEqual({ actions: [], unreadable: false });
    // Cut off, or none: nothing can be told.
    for (const logMessages of [
      truncated(landedCalls([payout(MINT)]).logMessages, 1),
      null,
    ])
      expect(read({ logMessages, instructions: null })).toEqual({
        actions: [],
        unreadable: true,
      });
  });
});

describe("for the pull watch: the token's events, and whether they are all of what ran", () => {
  test("a DLMM Pro pull: its event, readable, whether its logs are whole, cut off or missing", () => {
    for (const logMessages of [
      whole.logMessages,
      truncated(whole.logMessages, 4),
      null,
    ])
      expect(
        benchEventsOf(
          { logMessages, instructions: whole.instructions },
          { mint: MINT }
        )
      ).toEqual({ events: three.map((run) => run.event), readable: true });
  });

  test("one without its event: not readable, so nothing is excused", () => {
    const transaction = landedCalls([
      ranDlmmPull(names, { selfCall: null }).call,
      collect.call,
    ]);
    expect(benchEventsOf(transaction, { mint: MINT })).toEqual({
      events: [collect.event],
      readable: false,
    });
  });

  test("no instructions from the node: not readable", () => {
    expect(
      benchEventsOf(
        { logMessages: whole.logMessages, instructions: null },
        { mint: MINT }
      )
    ).toEqual({ events: [], readable: false });
  });

  test("a list missing one of its calls, or cut short, or none at all: not readable, so nothing is excused; logs cut off or missing change nothing", () => {
    const transaction = landedCalls([
      claim.call,
      ranDlmmCollect(names, { mint: OTHER_MINT }).call,
      collect.call,
    ]);
    const both = { events: [claim.event, collect.event], readable: true };
    expect(benchEventsOf(transaction, { mint: MINT })).toEqual(both);
    // DLMM Pro's events are in the list, not in the logs.
    for (const logMessages of [truncated(transaction.logMessages, 3), null])
      expect(
        benchEventsOf({ ...transaction, logMessages }, { mint: MINT })
      ).toEqual(both);
    // The claim's call to itself left out of the list.
    const claimsCall = transaction.instructions.indexOf(claim.selfCall!);
    expect(claimsCall).toBeGreaterThan(0);
    expect(
      benchEventsOf(
        {
          ...transaction,
          instructions: transaction.instructions.filter(
            (_, at) => at !== claimsCall
          ),
        },
        { mint: MINT }
      )
    ).toEqual({ events: [collect.event], readable: false });
    // The list cut short inside the claim, or none at all.
    for (const instructions of [transaction.instructions.slice(0, 2), null])
      expect(
        benchEventsOf({ ...transaction, instructions }, { mint: MINT })
      ).toEqual({ events: [], readable: false });
  });

  test("without logs: DLMM Pro's instructions with their events, readable; where none of the token's ran, nothing was taken", () => {
    const { instructions } = landedCalls([claim.call, payout(MINT)]);
    expect(
      benchEventsOf({ logMessages: null, instructions }, { mint: MINT })
    ).toEqual({ events: [claim.event], readable: true });
    // Another token's collection, Bench's other instructions, a stranger's.
    const others = landedCalls([
      ranDlmmCollect(names, { mint: OTHER_MINT }).call,
      payout(MINT),
      attacker([attackersSelfCall(collect.eventBytes)]),
    ]);
    expect(
      benchEventsOf(
        { logMessages: null, instructions: others.instructions },
        { mint: MINT }
      )
    ).toEqual({ events: [], readable: true });
    // And no instructions either: nothing can be told.
    expect(
      benchEventsOf({ logMessages: null, instructions: null }, { mint: MINT })
    ).toEqual({ events: [], readable: false });
  });

  test("an event of the program's own in the logs: not readable, whatever the calls' events say", () => {
    const fake = ranDlmmCollect(names, { feesClaimed: 2n, benchFees: 1n });
    expect(
      benchEventsOf(
        landedCalls([withInside(collect, eventLine(fake.eventBytes))]),
        { mint: MINT }
      )
    ).toEqual({ events: [collect.event], readable: false });
  });

  test("it reads Bench's program unless told another", () => {
    expect(collect.instruction.programAddress).toBe(BENCH_PROGRAM_ADDRESS);
    const run = ranDlmmCollect(otherNames);
    const transaction = landedCalls([run.call]);
    expect(benchEventsOf(transaction, { mint: MINT })).toEqual({
      events: [],
      readable: true,
    });
    expect(
      benchEventsOf(transaction, { mint: MINT, programAddress: OTHER_PROGRAM })
    ).toEqual({ events: [run.event], readable: true });
  });

  test("without logs, beside DAMM v2's: a DAMM v2 instruction of the token's leaves it unreadable, even a collection whose transfers add up; one of another token's doesn't", () => {
    for (const damm of [
      ranCollect({ mint: MINT }),
      ranClaim({ mint: MINT }),
      ranReseed({ mint: MINT, lamports: 99n }),
    ]) {
      const { instructions } = landedCalls([collect.call, asCall(damm)]);
      expect(
        benchEventsOf({ logMessages: null, instructions }, { mint: MINT })
          .readable
      ).toBe(false);
    }
    const { instructions } = landedCalls([
      collect.call,
      asCall(ranCollect({ mint: OTHER_MINT })),
    ]);
    expect(
      benchEventsOf({ logMessages: null, instructions }, { mint: MINT })
    ).toEqual({ events: [collect.event], readable: true });
  });
});

test("the events the runs carry are the generated client's encodings of what they say", () => {
  expect(Array.from(pull.eventBytes)).toEqual(
    Array.from(
      getPulledEventEncoder().encode({
        mint: MINT,
        owner: names.owner,
        pulls: 3,
        paid: 4_245_343_629n,
        kept: 0n,
        feesClaimed: 13_499_999n,
        benchFees: 6_749_999n,
        tokensSold: 2_100n,
        restartLiquidity: 0n,
        restartPending: false,
      })
    )
  );
  expect(Array.from(claim.eventBytes)).toEqual(
    Array.from(
      getFeesClaimedEventEncoder().encode({
        mint: MINT,
        owner: names.owner,
        feesClaimed: 27_201_511n,
        benchFees: 13_600_755n,
        paid: 77_777n,
      })
    )
  );
  expect(Array.from(collect.eventBytes)).toEqual(
    Array.from(
      getFeesCollectedEventEncoder().encode({
        mint: MINT,
        feesClaimed: 120_011n,
        benchFees: 60_005n,
        kept: 60_006n,
      })
    )
  );
  // Each run's call to itself names the program's event authority alone.
  for (const run of three)
    expect(run.selfCall).toEqual({
      programAddress: BENCH_PROGRAM_ADDRESS,
      accounts: [names.eventAuthority],
      data: Uint8Array.from([...EVENT_TAG, ...run.eventBytes]),
    });
});
