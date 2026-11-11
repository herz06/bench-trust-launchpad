import "./test-env";
import { describe, expect, test } from "bun:test";
import type { Address } from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  parseClaimFeesInstruction,
  parseCollectFeesInstruction,
  parseReseedInstruction,
  parseWithdrawAllInstruction,
} from "../../generated/bench";
import {
  benchEventsOf,
  benchInstructionsFor,
  readBenchActions,
} from "./program-actions";
import {
  address,
  frame,
  landed,
  ranClaim,
  ranCollect,
  ranOther,
  ranPull,
  ranReseed,
  type Ran,
} from "./test-bench-actions";
import type { ParsedLogs, WatchInstruction } from "./token-events-types";

const MINT = address(1);
const OTHER_MINT = address(2);
const OTHER_PROGRAM = address(5);

const read = (
  transaction: {
    logMessages: readonly string[] | null;
    instructions: readonly WatchInstruction[] | null;
  },
  mint: Address = MINT
) => readBenchActions(transaction, { mint });

/** What `read` gives, as kinds and whether each came with its event. */
const summary = (reading: ReturnType<typeof read>) => ({
  actions: reading.actions.map(
    ({ kind, event }) => `${kind}${event ? "" : " (no event)"}`
  ),
  unreadable: reading.unreadable,
});

describe("which instructions ran for a token", () => {
  const parts = [
    ranPull({ mint: MINT, pulls: 1 }),
    ranCollect({ mint: OTHER_MINT }),
    ranReseed({ mint: MINT }),
    ranOther({ mint: MINT }),
    ranClaim({ mint: MINT }),
    ranCollect({ mint: MINT }),
  ];

  test("the four, in the order they ran; another token's and Bench's other instructions are passed over", () => {
    const { instructions } = landed(parts);
    expect(benchInstructionsFor(instructions, MINT)).toEqual([
      "pulled",
      "reseeded",
      "fees_claimed",
      "fees_collected",
    ]);
    expect(benchInstructionsFor(instructions, OTHER_MINT)).toEqual([
      "fees_collected",
    ]);
    expect(benchInstructionsFor(instructions, address(9))).toEqual([]);
  });

  test("the mint is where the generated client puts it, for each of the four", () => {
    // The generated parsers name each account by its place: the same place
    // this module reads the mint from.
    const metas = (instruction: WatchInstruction) => ({
      programAddress: instruction.programAddress,
      accounts: instruction.accounts.map((account) => ({
        address: account,
        role: 0,
      })),
      data: instruction.data,
    });
    const [pull, , reseed, , claim, collect] = parts.map(
      ({ instruction }) => instruction
    );
    expect(parseWithdrawAllInstruction(metas(pull)).accounts.mint.address).toBe(
      MINT
    );
    expect(parseReseedInstruction(metas(reseed)).accounts.mint.address).toBe(
      MINT
    );
    expect(parseClaimFeesInstruction(metas(claim)).accounts.mint.address).toBe(
      MINT
    );
    expect(
      parseCollectFeesInstruction(metas(collect)).accounts.mint.address
    ).toBe(MINT);
  });

  test("the same bytes sent to another program are not Bench's", () => {
    const { instructions } = landed([
      ranPull({ mint: MINT, pulls: 1, programAddress: OTHER_PROGRAM }),
    ]);
    expect(benchInstructionsFor(instructions, MINT)).toEqual([]);
    // Unless that address is the program's, as on a local chain.
    expect(benchInstructionsFor(instructions, MINT, OTHER_PROGRAM)).toEqual([
      "pulled",
    ]);
  });

  test("an instruction too short to be one of the four, or to name a mint, is passed over", () => {
    const { instruction } = ranCollect({ mint: MINT });
    expect(
      benchInstructionsFor(
        [
          { ...instruction, data: instruction.data.slice(0, 7) },
          { ...instruction, data: new Uint8Array(0) },
          { ...instruction, accounts: instruction.accounts.slice(0, 3) },
        ],
        MINT
      )
    ).toEqual([]);
  });
});

describe("what Bench's program did for a token in a transaction", () => {
  test("whole logs that say what the instructions say: each instruction with its event", () => {
    const reading = read(
      landed([
        ranOther({ mint: MINT }),
        ranPull({ mint: MINT, pulls: 3, paid: 4_245_343_629n }),
        ranCollect({ mint: MINT }),
      ])
    );
    expect(summary(reading)).toEqual({
      actions: ["pulled", "fees_collected"],
      unreadable: false,
    });
    expect(reading.actions[0].event).toMatchObject({
      kind: "pulled",
      mint: MINT,
      pulls: 3,
      paid: 4_245_343_629n,
    });
    expect(reading.actions[1].event).toMatchObject({
      kind: "fees_collected",
      feesClaimed: 120_010n,
    });
  });

  test("another token's instruction and event in the same transaction aren't this token's", () => {
    const transaction = landed([
      ranCollect({ mint: OTHER_MINT }),
      ranPull({ mint: MINT, pulls: 1 }),
      ranClaim({ mint: OTHER_MINT }),
    ]);
    expect(summary(read(transaction))).toEqual({
      actions: ["pulled"],
      unreadable: false,
    });
    expect(summary(read(transaction, OTHER_MINT))).toEqual({
      actions: ["fees_collected", "fees_claimed"],
      unreadable: false,
    });
  });

  test("an instruction another program called is read like the transaction's own", () => {
    const collect = ranCollect({ mint: MINT, depth: 2 });
    const reading = read({
      logMessages: frame(OTHER_PROGRAM, collect.logs),
      // The node lists the caller's instruction, then what it called.
      instructions: [
        {
          programAddress: OTHER_PROGRAM,
          accounts: [MINT],
          data: new Uint8Array(1),
        },
        collect.instruction,
      ],
    });
    expect(summary(reading)).toEqual({
      actions: ["fees_collected"],
      unreadable: false,
    });
  });

  test("a transaction that only names the token reports nothing, whatever its logs look like", () => {
    const pull = ranPull({ mint: MINT, pulls: 1 });
    const stranger: WatchInstruction = {
      programAddress: OTHER_PROGRAM,
      accounts: [MINT],
      data: pull.instruction.data,
    };
    const nothing = { actions: [], unreadable: false };
    // A look-alike of a pull's event, printed by the stranger's own program.
    expect(
      summary(
        read({
          logMessages: frame(OTHER_PROGRAM, [pull.logs[2]]),
          instructions: [stranger],
        })
      )
    ).toEqual(nothing);
    // Logs filled until they were cut off.
    expect(
      summary(
        read({
          logMessages: [`Program ${OTHER_PROGRAM} invoke [1]`, "Log truncated"],
          instructions: [stranger],
        })
      )
    ).toEqual(nothing);
    // No logs at all.
    expect(
      summary(read({ logMessages: null, instructions: [stranger] }))
    ).toEqual(nothing);
  });

  test("logs that were cut off: every instruction is reported, none with an event", () => {
    const parts = [
      ranCollect({ mint: MINT }),
      ranPull({ mint: MINT, pulls: 1 }),
    ];
    const whole = landed(parts);
    // Cut off inside the pull, before its event: the collection's event
    // came whole, and still isn't used.
    const cut = {
      ...whole,
      logMessages: [
        ...whole.logMessages.slice(0, parts[0].logs.length + 2),
        "Log truncated",
      ],
    };
    expect(summary(read(cut))).toEqual({
      actions: ["fees_collected (no event)", "pulled (no event)"],
      unreadable: false,
    });
    // Cut off before anything of Bench's, and no logs at all.
    for (const logMessages of [["Log truncated"], null])
      expect(summary(read({ ...whole, logMessages }))).toEqual({
        actions: ["fees_collected (no event)", "pulled (no event)"],
        unreadable: false,
      });
    // Logs that end inside a frame were cut off without saying so.
    expect(
      summary(read({ ...whole, logMessages: whole.logMessages.slice(0, -1) }))
        .actions
    ).toEqual(["fees_collected (no event)", "pulled (no event)"]);
  });

  describe("logs that say something else than the instructions: unreadable, and no amount is taken", () => {
    const collect = ranCollect({ mint: MINT });
    const claim = ranClaim({ mint: MINT });

    test("an event no instruction accounts for", () => {
      // A second collection in the logs, as a forged line would look if a
      // node handed out a program's text line by line.
      expect(
        summary(
          read({
            logMessages: [...collect.logs, ...collect.logs],
            instructions: [collect.instruction],
          })
        )
      ).toEqual({ actions: ["fees_collected (no event)"], unreadable: true });
      // An event, and no instruction of the token at all.
      expect(
        summary(read({ logMessages: collect.logs, instructions: [] }))
      ).toEqual({ actions: [], unreadable: true });
    });

    test("an instruction without its event in whole logs", () => {
      expect(
        summary(
          read({
            logMessages: collect.logs,
            instructions: [collect.instruction, claim.instruction],
          })
        )
      ).toEqual({
        actions: ["fees_collected (no event)", "fees_claimed (no event)"],
        unreadable: true,
      });
    });

    test("events of another kind, or in another order", () => {
      expect(
        summary(
          read({
            logMessages: claim.logs,
            instructions: [collect.instruction],
          })
        )
      ).toEqual({ actions: ["fees_collected (no event)"], unreadable: true });
      expect(
        summary(
          read({
            logMessages: [...claim.logs, ...collect.logs],
            instructions: [collect.instruction, claim.instruction],
          })
        ).unreadable
      ).toBe(true);
    });

    test("logs cut off after showing what didn't run", () => {
      expect(
        summary(
          read({
            logMessages: [...claim.logs, "Log truncated"],
            instructions: [collect.instruction],
          })
        )
      ).toEqual({ actions: ["fees_collected (no event)"], unreadable: true });
    });
  });

  describe("a node that gives no instructions", () => {
    const collect = ranCollect({ mint: MINT });

    test("whole logs without any of the token's events: nothing ran", () => {
      expect(
        summary(
          read({
            logMessages: [
              ...ranOther({ mint: MINT }).logs,
              ...ranCollect({ mint: OTHER_MINT }).logs,
            ],
            instructions: null,
          })
        )
      ).toEqual({ actions: [], unreadable: false });
    });

    test("anything else can't be told", () => {
      for (const logMessages of [
        collect.logs,
        [...collect.logs.slice(0, 2), "Log truncated"],
        ["Log truncated"],
        null,
      ])
        expect(summary(read({ logMessages, instructions: null }))).toEqual({
          actions: [],
          unreadable: true,
        });
    });
  });

  test("a build of the program at another address is read as that", () => {
    const transaction = landed([
      ranPull({ mint: MINT, pulls: 1, programAddress: OTHER_PROGRAM }),
    ]);
    expect(summary(read(transaction))).toEqual({
      actions: [],
      unreadable: false,
    });
    expect(
      summary(
        readBenchActions(transaction, {
          mint: MINT,
          programAddress: OTHER_PROGRAM,
        })
      )
    ).toEqual({ actions: ["pulled"], unreadable: false });
  });
});

describe("for the pull watch: the token's events, and whether they are all of what ran", () => {
  const parts: Ran[] = [
    ranClaim({ mint: MINT }),
    ranCollect({ mint: OTHER_MINT }),
    ranReseed({ mint: MINT, lamports: 99n }),
  ];

  test("whole and matching: the events, readable", () => {
    const { events, readable } = benchEventsOf(landed(parts), { mint: MINT });
    expect(readable).toBe(true);
    expect(events.map((event) => event.kind)).toEqual([
      "fees_claimed",
      "reseeded",
    ]);
    expect(events[1]).toMatchObject({ lamports: 99n });
  });

  test("nothing of the token ran: no events, readable", () => {
    expect(benchEventsOf(landed(parts), { mint: address(9) })).toEqual({
      events: [],
      readable: true,
    });
  });

  test("cut off, mismatched or without instructions: not readable, so nothing is excused", () => {
    const nothing: ParsedLogs = { events: [], readable: false };
    const whole = landed(parts);
    for (const transaction of [
      {
        ...whole,
        logMessages: [...whole.logMessages.slice(0, 3), "Log truncated"],
      },
      { ...whole, logMessages: null },
      { ...whole, instructions: whole.instructions.slice(0, 2) },
      { ...whole, instructions: null },
    ])
      expect(benchEventsOf(transaction, { mint: MINT })).toEqual(nothing);
  });

  test("it reads Bench's program unless told another", () => {
    expect(parts[0].instruction.programAddress).toBe(BENCH_PROGRAM_ADDRESS);
  });
});
