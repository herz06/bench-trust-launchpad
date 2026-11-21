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
  benchInstructionsAt,
  benchInstructionsFor,
  collectionAmounts,
  readBenchActions,
} from "./program-actions";
import recorded from "./program-logs.fixture.json";
import {
  ACCOUNTS,
  address,
  frame,
  landed,
  ranClaim,
  ranCollect,
  ranOther,
  ranPull,
  ranReseed,
  systemTransfer,
  tokenTransfer,
  tokenTransferChecked,
  type Ran,
} from "./test-bench-actions";
import type {
  BenchAction,
  BenchActions,
  ParsedLogs,
  WatchInstruction,
} from "./token-events-types";

const MINT = address(1);
const OTHER_MINT = address(2);
const OTHER_PROGRAM = address(5);
/** Somebody's own accounts. */
const STRANGER = address(60);
const STRANGERS_TOKENS = address(61);
/** The accounts a collection's transfers name, and the pool's SOL vault its fees come from. */
const { saleVault, pullWsol, benchFees, dammTokenBVault: solVault } = ACCOUNTS;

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

/** A generated parser's view of an instruction: it names each account by its place. */
const metas = (instruction: WatchInstruction) => ({
  programAddress: instruction.programAddress,
  accounts: instruction.accounts.map((account) => ({
    address: account,
    role: 0,
  })),
  data: instruction.data,
});

/** A collection's three amounts. */
const amounts = (feesClaimed: bigint, benchHalf: bigint) => ({
  feesClaimed,
  benchFees: benchHalf,
  kept: feesClaimed - benchHalf,
});
/** What `ranCollect` claims and pays unless told otherwise. */
const USUAL = amounts(120_010n, 60_005n);
/** A collection as it is reported with amounts, from its event or from its transfers. */
const collected = (
  moved: ReturnType<typeof amounts>,
  mint: Address = MINT
): BenchAction => ({
  kind: "fees_collected",
  event: { kind: "fees_collected", mint, ...moved },
});
/** A collection whose transfers say something else than its event (which says the usual). */
const ODD = amounts(900n, 450n);
const oddCollect = (mint: Address = MINT) =>
  ranCollect({
    mint,
    calls: {
      fees: tokenTransferChecked(solVault, pullWsol, ODD.feesClaimed),
      benchHalf: systemTransfer(saleVault, benchFees, ODD.benchFees),
    },
  });

/** An instruction with its data cut off after `length` bytes. */
const short = (
  instruction: WatchInstruction,
  length: number
): WatchInstruction => ({
  ...instruction,
  data: instruction.data.slice(0, length),
});
/** An instruction with one byte of its data replaced. */
const withByte = (
  instruction: WatchInstruction,
  at: number,
  byte: number
): WatchInstruction => ({
  ...instruction,
  data: instruction.data.map((old, place) => (place === at ? byte : old)),
});
/** The same instruction sent to another program. */
const sentTo = (
  instruction: WatchInstruction,
  programAddress: Address
): WatchInstruction => ({ ...instruction, programAddress });

/**
 * Instructions that look like a collection's two transfers and aren't:
 * nobody but Bench's program moves the SOL vault's lamports, and nothing
 * but the Token program pays into the wrapped-SOL account.
 */
const LOOK_ALIKES: WatchInstruction[] = [
  // Somebody's own payment to `bench_fees`, and the SOL vault paying
  // somebody else (as it pays the fee payer its rent back).
  systemTransfer(STRANGER, benchFees, 999n),
  systemTransfer(saleVault, STRANGER, 999n),
  systemTransfer(benchFees, saleVault, 999n),
  // Token transfers to another account, whatever else they name.
  tokenTransfer(STRANGER, STRANGERS_TOKENS, 777n),
  tokenTransfer(pullWsol, STRANGERS_TOKENS, 777n),
  tokenTransfer(STRANGER, STRANGERS_TOKENS, 777n, pullWsol),
  tokenTransferChecked(STRANGER, STRANGERS_TOKENS, 555n),
  tokenTransferChecked(pullWsol, STRANGERS_TOKENS, 555n),
  tokenTransferChecked(STRANGER, STRANGERS_TOKENS, 555n, pullWsol),
  {
    ...tokenTransferChecked(STRANGER, STRANGERS_TOKENS, 555n),
    // The mint's place.
    accounts: [STRANGER, pullWsol, STRANGERS_TOKENS, STRANGER],
  },
  // The very transfers, sent to another program.
  sentTo(systemTransfer(saleVault, benchFees, 999n), OTHER_PROGRAM),
  sentTo(tokenTransfer(solVault, pullWsol, 777n), OTHER_PROGRAM),
  sentTo(tokenTransferChecked(solVault, pullWsol, 555n), OTHER_PROGRAM),
  // Other instructions of the two programs with the same accounts: the
  // System Program's tag is four bytes (258 isn't 2), and the Token
  // program's MintTo (7) and ApproveChecked (13) carry an amount too.
  withByte(systemTransfer(saleVault, benchFees, 999n), 0, 11),
  withByte(systemTransfer(saleVault, benchFees, 999n), 1, 1),
  withByte(tokenTransfer(solVault, pullWsol, 777n), 0, 7),
  withByte(tokenTransferChecked(solVault, pullWsol, 555n), 0, 13),
  // Too short to say what they are.
  short(systemTransfer(saleVault, benchFees, 999n), 3),
  short(tokenTransfer(solVault, pullWsol, 777n), 0),
];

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

  test("each with its place in the list, where what a collection called is listed too", () => {
    const { instructions } = landed(parts);
    // The other token's collection is the second, and eight more follow it.
    expect(benchInstructionsAt(instructions, MINT)).toEqual([
      { kind: "pulled", at: 0 },
      { kind: "reseeded", at: 10 },
      { kind: "fees_claimed", at: 12 },
      { kind: "fees_collected", at: 13 },
    ]);
    expect(benchInstructionsAt(instructions, OTHER_MINT)).toEqual([
      { kind: "fees_collected", at: 1 },
    ]);
    expect(benchInstructionsAt(instructions, address(9))).toEqual([]);
  });

  test("the mint is where the generated client puts it, for each of the four", () => {
    // The generated parsers name each account by its place: the same place
    // this module reads the mint from.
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
    expect(benchInstructionsAt(instructions, MINT, OTHER_PROGRAM)).toEqual([
      { kind: "pulled", at: 0 },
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

describe("what a collection moved, by the transfers it made", () => {
  /** The amounts of a collection that is first in its transaction, with whatever ran after it. */
  const amountsOf = (collect: Ran, after: WatchInstruction[] = []) =>
    collectionAmounts([...landed([collect]).instructions, ...after], 0);

  test("a collection as the node lists it: what it claimed, Bench's half and the owner's", () => {
    const collect = ranCollect({ mint: MINT });
    const { instructions } = landed([collect]);
    // Its own instruction, then what it called: the programs a collection
    // on devnet invoked, in that order, as its logs have them
    // (program-logs.fixture.json).
    const invoked = recorded.collection.logMessages.flatMap((line) => {
      const opened = /^Program (\S+) invoke \[\d+\]$/.exec(line);
      return opened ? [opened[1]] : [];
    });
    expect(invoked).toHaveLength(9);
    expect(
      instructions.map(({ programAddress }) => programAddress as string)
    ).toEqual(invoked);
    // The fifth is DAMM v2 paying the fees, the last the SOL vault paying
    // Bench's half.
    const { poolAuthority } = parseCollectFeesInstruction(
      metas(collect.instruction)
    ).accounts;
    expect(instructions[4]).toEqual(
      tokenTransferChecked(solVault, pullWsol, 120_010n, poolAuthority.address)
    );
    expect(instructions[8]).toEqual(
      systemTransfer(saleVault, benchFees, 60_005n)
    );
    expect(collectionAmounts(instructions, 0)).toEqual({
      feesClaimed: 120_010n,
      benchFees: 60_005n,
      kept: 60_005n,
    });
  });

  test("the SOL vault, the wrapped-SOL account and `bench_fees` are where the generated client puts them", () => {
    const { instruction } = ranCollect({ mint: MINT });
    // The generated parser names each account by its place. Transfers
    // between the accounts it names are found only if this module reads
    // the three from the same places: each is an address no other account
    // of the instruction has.
    const named = parseCollectFeesInstruction(metas(instruction)).accounts;
    for (const { address: one } of [
      named.saleVault,
      named.pullWsol,
      named.benchFees,
    ])
      expect(
        instruction.accounts.filter((account) => account === one)
      ).toHaveLength(1);
    expect(
      collectionAmounts(
        [
          instruction,
          tokenTransferChecked(STRANGER, named.pullWsol.address, 500n),
          systemTransfer(
            named.saleVault.address,
            named.benchFees.address,
            250n
          ),
        ],
        0
      )
    ).toEqual(amounts(500n, 250n));
  });

  test("other amounts: every byte of them, the odd lamport is the owner's, and Bench's half may be all of it", () => {
    expect(
      amountsOf(ranCollect({ mint: MINT, feesClaimed: 7n, benchFees: 3n }))
    ).toEqual({ feesClaimed: 7n, benchFees: 3n, kept: 4n });
    expect(
      amountsOf(
        ranCollect({
          mint: MINT,
          feesClaimed: 0xf1e2d3c4b5a69788n,
          benchFees: 0x0102030405060708n,
        })
      )
    ).toEqual(amounts(0xf1e2d3c4b5a69788n, 0x0102030405060708n));
    // The program pays Bench half; this module only asks that it isn't
    // more than was claimed.
    expect(
      amountsOf(ranCollect({ mint: MINT, feesClaimed: 5n, benchFees: 5n }))
    ).toEqual({ feesClaimed: 5n, benchFees: 5n, kept: 0n });
  });

  test("a plain transfer into the wrapped-SOL account counts like a checked one, and several add up", () => {
    expect(
      amountsOf(
        ranCollect({
          mint: MINT,
          calls: { fees: tokenTransfer(solVault, pullWsol, 120_010n) },
        })
      )
    ).toEqual(USUAL);
    expect(
      amountsOf(ranCollect({ mint: MINT }), [
        tokenTransfer(solVault, pullWsol, 10n),
        tokenTransferChecked(solVault, pullWsol, 5n),
      ])
    ).toEqual(amounts(120_025n, 60_005n));
  });

  test("two collections in one transaction, for two tokens or for one: each has its own", () => {
    for (const second of [OTHER_MINT, MINT]) {
      const { instructions } = landed([
        ranCollect({ mint: MINT }),
        ranCollect({ mint: second, feesClaimed: 500n, benchFees: 250n }),
      ]);
      expect(collectionAmounts(instructions, 0)).toEqual(USUAL);
      expect(collectionAmounts(instructions, 9)).toEqual(amounts(500n, 250n));
    }
  });

  test("what another of Bench's instructions called, before it or after it, isn't the collection's", () => {
    // What a claim or a pull of the same token moves, between the same
    // accounts.
    const called = [
      tokenTransferChecked(solVault, pullWsol, 40n),
      systemTransfer(saleVault, benchFees, 20n),
    ];
    // One of the four for this token, one for another, and one of Bench's
    // others.
    for (const { instruction } of [
      ranClaim({ mint: MINT }),
      ranPull({ mint: OTHER_MINT, pulls: 1 }),
      ranOther({ mint: OTHER_MINT }),
    ]) {
      const instructions = [
        instruction,
        ...called,
        ...landed([ranCollect({ mint: MINT })]).instructions,
        instruction,
        ...called,
      ];
      expect(collectionAmounts(instructions, 3)).toEqual(USUAL);
    }
  });

  test("look-alikes around it are passed over, whoever made them", () => {
    expect(amountsOf(ranCollect({ mint: MINT }), LOOK_ALIKES)).toEqual(USUAL);
    // Each by itself, so that none hides behind another.
    for (const lookAlike of LOOK_ALIKES)
      expect(amountsOf(ranCollect({ mint: MINT }), [lookAlike])).toEqual(USUAL);
    // A program that called the collection and then made them, and the
    // same before the collection.
    const wrapper: WatchInstruction = {
      programAddress: OTHER_PROGRAM,
      accounts: [MINT],
      data: new Uint8Array(1),
    };
    const { instructions } = landed([ranCollect({ mint: MINT })]);
    expect(
      collectionAmounts([wrapper, ...instructions, ...LOOK_ALIKES], 1)
    ).toEqual(USUAL);
    expect(
      collectionAmounts(
        [wrapper, ...LOOK_ALIKES, ...instructions],
        1 + LOOK_ALIKES.length
      )
    ).toEqual(USUAL);
    // Even the very transfers aren't the collection's if they ran before it.
    expect(
      collectionAmounts(
        [
          tokenTransferChecked(solVault, pullWsol, 40n),
          systemTransfer(saleVault, benchFees, 20n),
          ...instructions,
        ],
        2
      )
    ).toEqual(USUAL);
  });

  test("only a collection of Bench's program has amounts", () => {
    const collect = ranCollect({ mint: MINT });
    const { instructions } = landed([collect, ranClaim({ mint: MINT })]);
    // What it called, the claim after it, and places the list doesn't have.
    for (const at of [1, 4, 8, 9, 10, -1, 0.5, Number.NaN])
      expect(collectionAmounts(instructions, at)).toBeNull();
    // Another of Bench's instructions with a collection's accounts and
    // transfers.
    expect(
      collectionAmounts(
        [
          {
            ...collect.instruction,
            data: ranOther({ mint: MINT }).instruction.data,
          },
          ...collect.inner!,
        ],
        0
      )
    ).toBeNull();
    // The same bytes sent to another program…
    const elsewhere = (more: { feesClaimed?: bigint; benchFees?: bigint }) =>
      landed([
        ranCollect({ mint: MINT, programAddress: OTHER_PROGRAM, ...more }),
      ]).instructions;
    expect(collectionAmounts(elsewhere({}), 0)).toBeNull();
    // …unless that address is the program's, as on a local chain: then its
    // instructions are the ones that end what a collection called.
    const twice = [
      ...elsewhere({}),
      ...elsewhere({ feesClaimed: 500n, benchFees: 250n }),
    ];
    expect(collectionAmounts(twice, 0, OTHER_PROGRAM)).toEqual(USUAL);
    expect(collectionAmounts(twice, 9, OTHER_PROGRAM)).toEqual(
      amounts(500n, 250n)
    );
  });

  test("an instruction's data is read from its own start, wherever it lies in memory", () => {
    const moved = (instruction: WatchInstruction): WatchInstruction => {
      const memory = new Uint8Array(16 + instruction.data.length).fill(255);
      memory.set(instruction.data, 16);
      return { ...instruction, data: memory.subarray(16) };
    };
    const { instructions } = landed([ranCollect({ mint: MINT })]);
    expect(collectionAmounts(instructions.map(moved), 0)).toEqual(USUAL);
  });

  describe("transfers that don't add up to a collection: no amounts, and it is reported without its event", () => {
    const list = (collect: Ran) => landed([collect]).instructions;
    const usual = () => list(ranCollect({ mint: MINT }));
    const cutAccounts = (count: number) => {
      const collect = ranCollect({ mint: MINT });
      return list({
        ...collect,
        instruction: {
          ...collect.instruction,
          accounts: collect.instruction.accounts.slice(0, count),
        },
      });
    };
    const cases: [string, WatchInstruction[]][] = [
      [
        "no transfer to `bench_fees`",
        list(ranCollect({ mint: MINT, calls: { benchHalf: null } })),
      ],
      [
        "two transfers to `bench_fees`",
        [...usual(), systemTransfer(saleVault, benchFees, 1n)],
      ],
      [
        "a transfer of nothing to `bench_fees`",
        list(
          ranCollect({
            mint: MINT,
            calls: { benchHalf: systemTransfer(saleVault, benchFees, 0n) },
          })
        ),
      ],
      [
        "nothing into the wrapped-SOL account",
        list(ranCollect({ mint: MINT, calls: { fees: null } })),
      ],
      [
        "less into the wrapped-SOL account than went to `bench_fees`",
        list(
          ranCollect({
            mint: MINT,
            calls: { fees: tokenTransferChecked(solVault, pullWsol, 60_004n) },
          })
        ),
      ],
      [
        "the transfer to `bench_fees` without all of its lamports",
        list(
          ranCollect({
            mint: MINT,
            calls: {
              benchHalf: short(
                systemTransfer(saleVault, benchFees, 60_005n),
                11
              ),
            },
          })
        ),
      ],
      [
        "a second transfer to `bench_fees` that can't be read",
        [...usual(), short(systemTransfer(saleVault, benchFees, 1n), 4)],
      ],
      [
        "the transfer into the wrapped-SOL account without all of its amount",
        list(
          ranCollect({
            mint: MINT,
            calls: {
              fees: short(tokenTransfer(solVault, pullWsol, 120_010n), 8),
            },
          })
        ),
      ],
      [
        "a checked transfer into the wrapped-SOL account without its decimals",
        list(
          ranCollect({
            mint: MINT,
            calls: {
              fees: short(
                tokenTransferChecked(solVault, pullWsol, 120_010n),
                9
              ),
            },
          })
        ),
      ],
      [
        "a second transfer into the wrapped-SOL account that can't be read",
        [...usual(), short(tokenTransfer(solVault, pullWsol, 10n), 1)],
      ],
      ["an instruction that doesn't name `bench_fees`", cutAccounts(8)],
      [
        "an instruction that doesn't name its wrapped-SOL account",
        cutAccounts(7),
      ],
      ["an instruction that doesn't name its SOL vault", cutAccounts(6)],
    ];

    for (const [what, instructions] of cases)
      test(what, () => {
        expect(collectionAmounts(instructions, 0)).toBeNull();
        // As before there were amounts to read: it ran, and what it moved
        // isn't known.
        for (const logMessages of [["Log truncated"], null]) {
          expect(read({ logMessages, instructions })).toEqual({
            actions: [{ kind: "fees_collected", event: null }],
            unreadable: false,
          });
          expect(
            benchEventsOf({ logMessages, instructions }, { mint: MINT })
          ).toEqual({ events: [], readable: false });
        }
      });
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

  test("whole logs that agree: a collection's amounts are its event's, whatever its transfers say", () => {
    const transaction = landed([oddCollect()]);
    expect(collectionAmounts(transaction.instructions, 0)).toEqual(ODD);
    expect(read(transaction)).toEqual({
      actions: [collected(USUAL)],
      unreadable: false,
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
    // Nor do a collection's transfers without a collection.
    expect(
      summary(
        read({
          logMessages: ["Log truncated"],
          instructions: [stranger, ...ranCollect({ mint: MINT }).inner!],
        })
      )
    ).toEqual(nothing);
  });

  test("logs that were cut off: a pull, a claim and a restart are reported without their events", () => {
    const parts = [
      ranClaim({ mint: MINT }),
      ranPull({ mint: MINT, pulls: 1 }),
      ranReseed({ mint: MINT }),
    ].map((part) => {
      const { accounts } = part.instruction;
      return {
        ...part,
        inner: [
          // Transfers like a collection's, as a claim and a pull make them
          // too…
          tokenTransferChecked(solVault, pullWsol, 120_010n),
          systemTransfer(saleVault, benchFees, 60_005n),
          // …and the same between the accounts each of the three has where
          // a collection has its own.
          tokenTransferChecked(solVault, accounts[7], 120_010n),
          systemTransfer(accounts[6], accounts[8], 60_005n),
        ],
      };
    });
    const whole = landed(parts);
    const without: BenchActions = {
      actions: [
        { kind: "fees_claimed", event: null },
        { kind: "pulled", event: null },
        { kind: "reseeded", event: null },
      ],
      unreadable: false,
    };
    for (const logMessages of [
      // Cut off inside the pull, before its event: the claim's event came
      // whole, and still isn't used.
      [
        ...whole.logMessages.slice(0, parts[0].logs.length + 2),
        "Log truncated",
      ],
      // Cut off before anything of Bench's, and no logs at all.
      ["Log truncated"],
      null,
      // Logs that end inside a frame were cut off without saying so.
      whole.logMessages.slice(0, -1),
    ])
      expect(read({ ...whole, logMessages })).toEqual(without);
  });

  describe("a collection whose logs don't give its event: the amounts of its transfers", () => {
    test("logs that were cut off, or none", () => {
      const parts = [oddCollect(), ranPull({ mint: MINT, pulls: 1 })];
      const whole = landed(parts);
      for (const logMessages of [
        // Cut off inside the pull, before its event: the collection's event
        // came whole, and still isn't the one used.
        [
          ...whole.logMessages.slice(0, parts[0].logs.length + 2),
          "Log truncated",
        ],
        // Cut off before anything of Bench's, and no logs at all.
        ["Log truncated"],
        null,
        // Logs that end inside a frame were cut off without saying so.
        whole.logMessages.slice(0, -1),
      ])
        expect(read({ ...whole, logMessages })).toEqual({
          actions: [collected(ODD), { kind: "pulled", event: null }],
          unreadable: false,
        });
    });

    test("logs that somebody's own program filled before the collection ran", () => {
      const logger = address(77);
      const filler = `Program log: ${"x".repeat(900)}`;
      const reading = read({
        // 10,000 bytes are used up before Bench's frame opens: its lines
        // are gone.
        logMessages: [
          `Program ${logger} invoke [1]`,
          ...Array.from({ length: 10 }, () => filler),
          "Log truncated",
        ],
        instructions: [
          { programAddress: logger, accounts: [], data: new Uint8Array([1]) },
          ...landed([ranCollect({ mint: MINT })]).instructions,
        ],
      });
      expect(reading).toEqual({
        actions: [collected(USUAL)],
        unreadable: false,
      });
    });

    test("two collections for two tokens in one transaction: each token gets its own", () => {
      const transaction = {
        logMessages: ["Log truncated"],
        instructions: landed([
          ranCollect({ mint: MINT }),
          ranCollect({ mint: OTHER_MINT, feesClaimed: 500n, benchFees: 250n }),
        ]).instructions,
      };
      expect(read(transaction)).toEqual({
        actions: [collected(USUAL)],
        unreadable: false,
      });
      expect(read(transaction, OTHER_MINT)).toEqual({
        actions: [collected(amounts(500n, 250n), OTHER_MINT)],
        unreadable: false,
      });
    });

    test("two collections of one token in one transaction: each its own, in the order they ran", () => {
      const reading = read({
        logMessages: null,
        instructions: landed([
          ranCollect({ mint: MINT, feesClaimed: 500n, benchFees: 250n }),
          ranOther({ mint: MINT }),
          ranCollect({ mint: MINT }),
        ]).instructions,
      });
      expect(reading).toEqual({
        actions: [collected(amounts(500n, 250n)), collected(USUAL)],
        unreadable: false,
      });
    });

    test("a program that called the collection and then made look-alike transfers of its own", () => {
      const reading = read({
        logMessages: [`Program ${OTHER_PROGRAM} invoke [1]`, "Log truncated"],
        // The node lists the caller's instruction, then everything called
        // inside it: the collection, what that called, and the caller's own.
        instructions: [
          {
            programAddress: OTHER_PROGRAM,
            accounts: [MINT],
            data: new Uint8Array(1),
          },
          ...landed([ranCollect({ mint: MINT })]).instructions,
          // From its own account to `bench_fees`, and tokens to another
          // account.
          systemTransfer(STRANGER, benchFees, 999n),
          tokenTransfer(STRANGER, STRANGERS_TOKENS, 777n),
          tokenTransferChecked(STRANGER, STRANGERS_TOKENS, 555n),
        ],
      });
      expect(reading).toEqual({
        actions: [collected(USUAL)],
        unreadable: false,
      });
    });

    test("a collection next to a claim: only the collection has amounts", () => {
      const reading = read({
        logMessages: ["Log truncated"],
        instructions: landed([
          ranClaim({ mint: MINT }),
          ranCollect({ mint: MINT }),
        ]).instructions,
      });
      expect(reading).toEqual({
        actions: [{ kind: "fees_claimed", event: null }, collected(USUAL)],
        unreadable: false,
      });
    });
  });

  describe("logs that say something else than the instructions: unreadable, and no amount is taken from them", () => {
    const collect = oddCollect();
    const claim = ranClaim({ mint: MINT });
    const { instructions } = landed([collect]);

    test("an event no instruction accounts for", () => {
      // A second collection in the logs, as a forged line would look if a
      // node handed out a program's text line by line. The collection that
      // ran has the amounts of its transfers, not an event's.
      expect(
        read({ logMessages: [...collect.logs, ...collect.logs], instructions })
      ).toEqual({ actions: [collected(ODD)], unreadable: true });
      // The same for a claim, which has no amounts then.
      expect(
        read({
          logMessages: [...claim.logs, ...claim.logs],
          instructions: [claim.instruction],
        })
      ).toEqual({
        actions: [{ kind: "fees_claimed", event: null }],
        unreadable: true,
      });
      // An event, and no instruction of the token at all.
      expect(
        summary(read({ logMessages: collect.logs, instructions: [] }))
      ).toEqual({ actions: [], unreadable: true });
    });

    test("an instruction without its event in whole logs", () => {
      expect(
        read({
          logMessages: collect.logs,
          instructions: [...instructions, claim.instruction],
        })
      ).toEqual({
        actions: [collected(ODD), { kind: "fees_claimed", event: null }],
        unreadable: true,
      });
      // A collection without its event, and without transfers that add up.
      expect(
        read({
          logMessages: claim.logs,
          instructions: [claim.instruction, collect.instruction],
        })
      ).toEqual({
        actions: [
          { kind: "fees_claimed", event: null },
          { kind: "fees_collected", event: null },
        ],
        unreadable: true,
      });
    });

    test("events of another kind, or in another order", () => {
      expect(read({ logMessages: claim.logs, instructions })).toEqual({
        actions: [collected(ODD)],
        unreadable: true,
      });
      expect(
        read({
          logMessages: [...claim.logs, ...collect.logs],
          instructions: [...instructions, claim.instruction],
        })
      ).toEqual({
        actions: [collected(ODD), { kind: "fees_claimed", event: null }],
        unreadable: true,
      });
    });

    test("logs cut off after showing what didn't run", () => {
      expect(
        read({ logMessages: [...claim.logs, "Log truncated"], instructions })
      ).toEqual({ actions: [collected(ODD)], unreadable: true });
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

    // And so are a collection's transfers where its logs were cut off.
    const collection = {
      logMessages: ["Log truncated"],
      instructions: landed([
        ranCollect({ mint: MINT, programAddress: OTHER_PROGRAM }),
      ]).instructions,
    };
    expect(read(collection)).toEqual({ actions: [], unreadable: false });
    expect(
      readBenchActions(collection, {
        mint: MINT,
        programAddress: OTHER_PROGRAM,
      })
    ).toEqual({ actions: [collected(USUAL)], unreadable: false });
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

  test("a collection whose logs were cut off counts with the amounts of its transfers: readable; one that came without logs doesn't", () => {
    const { instructions } = landed([oddCollect(OTHER_MINT)]);
    const itsEvent = collected(ODD, OTHER_MINT).event!;
    for (const logMessages of [
      ["Log truncated"],
      [`Program ${OTHER_PROGRAM} invoke [1]`, "Log truncated"],
    ])
      expect(
        benchEventsOf({ logMessages, instructions }, { mint: OTHER_MINT })
      ).toEqual({ events: [itsEvent], readable: true });
    // The watch excuses no DAMM v2 transaction without logs.
    expect(
      benchEventsOf({ logMessages: null, instructions }, { mint: OTHER_MINT })
    ).toEqual({ events: [itsEvent], readable: false });
    // In whole logs it counts with its event, as before.
    expect(
      benchEventsOf(landed([oddCollect(OTHER_MINT)]), { mint: OTHER_MINT })
    ).toEqual({
      events: [collected(USUAL, OTHER_MINT).event!],
      readable: true,
    });
  });

  test("without logs: a DAMM v2 instruction of the token's, any of the four, leaves nothing readable; where none of the token's ran, nothing was taken", () => {
    for (const ran of [
      ranClaim({ mint: MINT }),
      ranCollect({ mint: MINT }),
      ranReseed({ mint: MINT, lamports: 99n }),
      ranPull({ mint: MINT, pulls: 1 }),
    ]) {
      const { instructions } = landed([ran, ranOther({ mint: MINT })]);
      expect(
        benchEventsOf({ logMessages: null, instructions }, { mint: MINT })
          .readable
      ).toBe(false);
    }
    // Another token's collection, Bench's other instructions, a stranger's.
    const { instructions } = landed([
      ranCollect({ mint: OTHER_MINT }),
      ranOther({ mint: MINT }),
    ]);
    expect(
      benchEventsOf({ logMessages: null, instructions }, { mint: MINT })
    ).toEqual({ events: [], readable: true });
    // And no instructions either: nothing can be told.
    expect(
      benchEventsOf({ logMessages: null, instructions: null }, { mint: MINT })
    ).toEqual({ events: [], readable: false });
  });

  test("next to an instruction that came without its event, it isn't all of what ran: not readable", () => {
    const whole = landed([oddCollect(), ranClaim({ mint: MINT })]);
    expect(
      benchEventsOf(
        { ...whole, logMessages: ["Log truncated"] },
        { mint: MINT }
      )
    ).toEqual({ events: [collected(ODD).event!], readable: false });
  });

  test("logs that say something else than the instructions: not readable, whatever a collection's transfers say", () => {
    const collect = oddCollect();
    expect(
      benchEventsOf(
        {
          logMessages: [...collect.logs, ...collect.logs],
          instructions: landed([collect]).instructions,
        },
        { mint: MINT }
      )
    ).toEqual({ events: [collected(ODD).event!], readable: false });
  });

  test("it reads Bench's program unless told another", () => {
    expect(parts[0].instruction.programAddress).toBe(BENCH_PROGRAM_ADDRESS);
    const transaction = {
      logMessages: ["Log truncated"],
      instructions: landed([
        ranCollect({ mint: MINT, programAddress: OTHER_PROGRAM }),
      ]).instructions,
    };
    expect(benchEventsOf(transaction, { mint: MINT })).toEqual({
      events: [],
      readable: true,
    });
    expect(
      benchEventsOf(transaction, { mint: MINT, programAddress: OTHER_PROGRAM })
    ).toEqual({ events: [collected(USUAL).event!], readable: true });
  });
});
