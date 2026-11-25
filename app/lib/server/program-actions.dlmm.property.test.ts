/**
 * Property tests of what Bench's program did for a token (program-actions.ts)
 * where DLMM Pro's instructions run, over random transactions
 * (test-dlmm-runtime.ts): DLMM Pro's three, some called by an attacker's
 * program among look-alikes of Bench's events, beside an attacker's program
 * on its own, Bench's payout and others' payments, and now and then a DLMM
 * Pro instruction's call to itself spoiled. As a node gives them whole, cut
 * off, without logs or without instructions, or listing an instruction too
 * few or too many. What must hold:
 * - nothing is reported that the node doesn't list: the actions are exactly
 *   the token's instructions of the three, in order;
 * - a DLMM Pro instruction's amounts are its own call's event, however the
 *   logs look, and never a look-alike's;
 * - a spoiled call gives that instruction no event and makes the
 *   transaction unreadable, and changes nothing else;
 * - without instructions, logs that show Bench's program calling itself
 *   don't say that nothing ran.
 * The same where they run beside DAMM v2's (test-bench-runtime.ts), whose
 * instructions read exactly as they do without DLMM Pro's.
 * No network:
 *   bun test --conditions=react-server app/lib/server/program-actions.dlmm.property.test.ts
 */
import "./test-env";
import { describe, expect, test } from "bun:test";
import type { Address } from "@solana/kit";
import fc from "fast-check";
import {
  BENCH_PROGRAM_ADDRESS,
  BenchInstruction,
  identifyBenchInstruction,
  parseDlmmClaimFeesInstruction,
  parseDlmmCollectFeesInstruction,
  parseDlmmWithdrawAllInstruction,
} from "../../generated/bench";
import { instructionsOf, truncated } from "../chain/test-runtime";
import { propertyOptions, propertyTimeout } from "../property-testing";
import {
  benchEventsOf,
  benchInstructionsAt,
  readBenchActions,
} from "./program-actions";
import { address, ranOther } from "./test-bench-actions";
import { landedOf } from "./test-bench-runtime";
import {
  dlmmNames,
  ranDlmmClaim,
  ranDlmmCollect,
  ranDlmmPull,
} from "./test-dlmm-actions";
import {
  dlmmTransactionArb,
  landedDlmm,
  landedMixed,
  MINT,
  mixedTransactionArb,
  OTHER_MINT,
  type DlmmRun,
  type MixedRun,
} from "./test-dlmm-runtime";
import type { BenchAction, WatchInstruction } from "./token-events-types";

/** Generated transactions take a while on a busy machine: each test gets this long. */
const SLOW = propertyTimeout(60_000);

const names = await dlmmNames();
const transactions = mixedTransactionArb(names);
/** Transactions with DLMM Pro's instructions and no DAMM v2 instruction. */
const dlmmTransactions = dlmmTransactionArb(names);

const read = (
  transaction: {
    logMessages: readonly string[] | null;
    instructions: readonly WatchInstruction[] | null;
  },
  mint: Address
) => readBenchActions(transaction, { mint });

const spoiled = (run: MixedRun) =>
  run.source === "self-call" && run.spoiled !== "none";

/** A DLMM Pro instruction as reported: its own call's event, or none where that call was spoiled. */
const fromItsCall = (run: MixedRun): BenchAction => ({
  kind: run.kind,
  event: spoiled(run) ? null : run.event,
});

/** A DAMM v2 instruction as reported where the logs don't give its event: only a collection keeps its amounts, from its transfers. */
const withoutLogs = (run: MixedRun): BenchAction => ({
  kind: run.kind,
  event: run.kind === "fees_collected" ? run.event : null,
});

describe("DLMM Pro's instructions beside DAMM v2's (readBenchActions)", () => {
  test(
    "whole logs: DAMM v2's with their log events, DLMM Pro's with their own calls' events; a spoiled call gives none, and the transaction is unreadable",
    () => {
      fc.assert(
        fc.property(
          transactions,
          fc.constantFrom(MINT, OTHER_MINT),
          (transaction, mint) => {
            const { logMessages, instructions, ran } = landedMixed(
              transaction,
              mint
            );
            expect(read({ logMessages, instructions }, mint)).toEqual({
              actions: ran.map((run) =>
                run.source === "self-call"
                  ? fromItsCall(run)
                  : { kind: run.kind, event: run.event }
              ),
              unreadable: ran.some(spoiled),
            });
          }
        ),
        propertyOptions(200)
      );
    },
    SLOW
  );

  test(
    "logs cut off anywhere, or none: DLMM Pro's still with their own calls' events; DAMM v2's without theirs, but a collection's transfers",
    () => {
      fc.assert(
        fc.property(
          transactions,
          fc.nat(),
          fc.boolean(),
          (transaction, pick, none) => {
            const { logMessages, instructions, ran } = landedMixed(
              transaction,
              MINT
            );
            const logs = none
              ? null
              : truncated(logMessages, pick % (logMessages.length + 1));
            expect(read({ logMessages: logs, instructions }, MINT)).toEqual({
              actions: ran.map((run) =>
                run.source === "self-call" ? fromItsCall(run) : withoutLogs(run)
              ),
              unreadable: ran.some(spoiled),
            });
          }
        ),
        propertyOptions(200)
      );
    },
    SLOW
  );

  test(
    "DAMM v2's instructions read exactly as in the same transaction without DLMM Pro's, logs whole or none",
    () => {
      fc.assert(
        fc.property(
          transactions,
          fc.constantFrom(MINT, OTHER_MINT),
          fc.boolean(),
          (transaction, mint, none) => {
            const mixed = landedMixed(transaction, mint);
            const reading = read(
              {
                logMessages: none ? null : mixed.logMessages,
                instructions: mixed.instructions,
              },
              mint
            );
            // The same transaction without DLMM Pro's parts.
            const alone = landedOf(
              {
                calls: transaction.calls.filter(
                  (call) =>
                    ![...transaction.dlmm.values()].some(
                      (run) =>
                        run.call === call ||
                        call.body.some((part) => part === run.call)
                    )
                ),
                runs: transaction.damm,
                lookAlikes: new Map(),
              },
              mint
            );
            const without = read(
              {
                logMessages: none ? null : alone.logMessages,
                instructions: alone.instructions,
              },
              mint
            );
            expect(
              reading.actions.filter((_, at) => mixed.ran[at].source === "log")
            ).toEqual(without.actions);
            expect(reading.unreadable).toBe(
              without.unreadable || mixed.ran.some(spoiled)
            );
          }
        ),
        propertyOptions(200)
      );
    },
    SLOW
  );

  test(
    "no instructions from the node: nothing reported, and only whole logs without the token's events and without a call of Bench's program to itself say that nothing ran",
    () => {
      fc.assert(
        fc.property(
          transactions,
          fc.nat(),
          fc.constantFrom("whole", "cut", "none"),
          (transaction, pick, logs) => {
            const { logMessages, ran, selfCalls } = landedMixed(
              transaction,
              MINT
            );
            const given =
              logs === "whole"
                ? logMessages
                : logs === "cut"
                  ? truncated(logMessages, pick % (logMessages.length + 1))
                  : null;
            const logged = ran.filter((run) => run.source === "log");
            expect(
              read({ logMessages: given, instructions: null }, MINT)
            ).toEqual({
              actions: [],
              unreadable: !(
                logs === "whole" &&
                logged.length === 0 &&
                selfCalls === 0
              ),
            });
          }
        ),
        propertyOptions(200)
      );
    },
    SLOW
  );

  test(
    "in the pull watch's shape: readable only where every instruction came with its own event, and, without logs, only where none of DAMM v2's ran",
    () => {
      fc.assert(
        fc.property(
          transactions,
          fc.nat(),
          fc.constantFrom("whole", "cut", "none"),
          (transaction, pick, logs) => {
            const { logMessages, instructions, ran } = landedMixed(
              transaction,
              MINT
            );
            const given = ran.map((run) =>
              run.source === "self-call"
                ? fromItsCall(run)
                : logs === "whole"
                  ? { kind: run.kind, event: run.event }
                  : withoutLogs(run)
            );
            const events = given.flatMap(({ event }) => (event ? [event] : []));
            expect(
              benchEventsOf(
                {
                  logMessages:
                    logs === "whole"
                      ? logMessages
                      : logs === "cut"
                        ? truncated(
                            logMessages,
                            pick % (logMessages.length + 1)
                          )
                        : null,
                  instructions,
                },
                { mint: MINT }
              )
            ).toEqual({
              events,
              readable:
                !ran.some(spoiled) &&
                events.length === ran.length &&
                (logs !== "none" || ran.every((run) => run.source !== "log")),
            });
          }
        ),
        propertyOptions(200)
      );
    },
    SLOW
  );
});

/** A DLMM Pro instruction as reported: its own call's event, or none where that call was spoiled. */
const ownAction = (run: DlmmRun): BenchAction => ({
  kind: run.kind,
  event: run.spoiled === "none" ? run.event : null,
});

describe("DLMM Pro's instructions alone (readBenchActions)", () => {
  test(
    "whole logs: each instruction with its own call's event, and nothing else; a spoiled call gives none, and the transaction is unreadable",
    () => {
      fc.assert(
        fc.property(
          dlmmTransactions,
          fc.constantFrom(MINT, OTHER_MINT),
          (transaction, mint) => {
            const { logMessages, instructions, ran } = landedDlmm(
              transaction,
              mint
            );
            expect(read({ logMessages, instructions }, mint)).toEqual({
              actions: ran.map(fromItsCall),
              unreadable: ran.some(spoiled),
            });
          }
        ),
        propertyOptions(200)
      );
    },
    SLOW
  );

  test(
    "logs cut off anywhere, or none: the same, each with its own call's event",
    () => {
      fc.assert(
        fc.property(
          dlmmTransactions,
          fc.nat(),
          fc.boolean(),
          (transaction, pick, none) => {
            const { logMessages, instructions, ran } = landedDlmm(
              transaction,
              MINT
            );
            const logs = none
              ? null
              : truncated(logMessages, pick % (logMessages.length + 1));
            expect(read({ logMessages: logs, instructions }, MINT)).toEqual({
              actions: ran.map(fromItsCall),
              unreadable: ran.some(spoiled),
            });
          }
        ),
        propertyOptions(200)
      );
    },
    SLOW
  );

  test(
    "no instructions from the node: nothing reported, and only whole logs without a call of Bench's program to itself say that nothing ran",
    () => {
      fc.assert(
        fc.property(
          dlmmTransactions,
          fc.nat(),
          fc.constantFrom("whole", "cut", "none"),
          (transaction, pick, logs) => {
            const { logMessages, selfCalls } = landedDlmm(transaction, MINT);
            const given =
              logs === "whole"
                ? logMessages
                : logs === "cut"
                  ? truncated(logMessages, pick % (logMessages.length + 1))
                  : null;
            expect(
              read({ logMessages: given, instructions: null }, MINT)
            ).toEqual({
              actions: [],
              unreadable: !(logs === "whole" && selfCalls === 0),
            });
          }
        ),
        propertyOptions(200)
      );
    },
    SLOW
  );

  test(
    "a node that lists one of the three fewer, with all it called, or one more, without its calls: exactly what it lists is reported, each with its own call's event; one more is unreadable",
    () => {
      fc.assert(
        fc.property(
          dlmmTransactions,
          fc.nat(),
          fc.boolean(),
          fc.constantFrom("whole", "none"),
          (transaction, pick, fewer, logs) => {
            const { logMessages, instructions, ran, selfCalls } = landedDlmm(
              transaction,
              MINT
            );
            const listed = [...instructions];
            let extra: {
              instruction: WatchInstruction;
              action: BenchAction;
            } | null = null;
            if (fewer) {
              if (ran.length === 0) return;
              const gone = ran[pick % ran.length];
              const run = transaction.dlmm.get(instructions[gone.at])!;
              listed.splice(gone.at, instructionsOf([run.call]).length);
            } else {
              // One of the three, listed between two of the transaction's
              // own calls without anything it called.
              const made = [ranDlmmPull, ranDlmmClaim, ranDlmmCollect][
                pick % 3
              ](names, { mint: MINT });
              extra = {
                instruction: made.instruction,
                action: { kind: made.kind, event: null },
              };
              const between = [0];
              for (const call of transaction.calls)
                between.push(between.at(-1)! + instructionsOf([call]).length);
              listed.splice(
                between[pick % between.length],
                0,
                made.instruction
              );
            }
            const result = read(
              {
                logMessages: logs === "whole" ? logMessages : null,
                instructions: listed,
              },
              MINT
            );
            // Reported: the token's instructions the node lists, in its order.
            const expected = listed.flatMap((instruction) => {
              if (extra && instruction === extra.instruction)
                return [extra.action];
              const run = transaction.dlmm.get(instruction);
              return run && run.event.mint === MINT ? [ownAction(run)] : [];
            });
            expect(result.actions).toEqual(expected);
            // One without its calls has no event, and has to be looked at.
            // One left out with all it called leaves nothing to tell it by:
            // on DLMM Pro an instruction's event goes with its calls, and
            // the logs aren't held against the list. Only a list no longer
            // than the transaction's own calls, where whole logs show the
            // program calling itself, is looked at: it is missing what they
            // called.
            expect(result.unreadable).toBe(
              extra !== null ||
                expected.some((action) => action.event === null) ||
                (logs === "whole" &&
                  selfCalls > 0 &&
                  listed.length <= transaction.calls.length)
            );
          }
        ),
        propertyOptions(200)
      );
    },
    SLOW
  );

  test(
    "in the pull watch's shape: readable only where every instruction came with its own event, whole logs, cut off or none",
    () => {
      fc.assert(
        fc.property(
          dlmmTransactions,
          fc.nat(),
          fc.constantFrom("whole", "cut", "none"),
          (transaction, pick, logs) => {
            const { logMessages, instructions, ran } = landedDlmm(
              transaction,
              MINT
            );
            const events = ran
              .map(fromItsCall)
              .flatMap(({ event }) => (event ? [event] : []));
            expect(
              benchEventsOf(
                {
                  logMessages:
                    logs === "whole"
                      ? logMessages
                      : logs === "cut"
                        ? truncated(
                            logMessages,
                            pick % (logMessages.length + 1)
                          )
                        : null,
                  instructions,
                },
                { mint: MINT }
              )
            ).toEqual({
              events,
              readable: !ran.some(spoiled) && events.length === ran.length,
            });
          }
        ),
        propertyOptions(200)
      );
    },
    SLOW
  );
});

describe("which of DLMM Pro's three ran for a token (benchInstructionsAt)", () => {
  /** The three, by the generated client's names, each with its own parser. */
  const PARSERS = new Map<BenchInstruction, (instruction: never) => unknown>([
    [
      BenchInstruction.DlmmWithdrawAll,
      parseDlmmWithdrawAllInstruction as never,
    ],
    [BenchInstruction.DlmmClaimFees, parseDlmmClaimFeesInstruction as never],
    [
      BenchInstruction.DlmmCollectFees,
      parseDlmmCollectFeesInstruction as never,
    ],
  ]);

  /** The token an instruction of the three names, read by the generated client's own parser; null for anything else. */
  function parsedMint(instruction: WatchInstruction): Address | null {
    if (instruction.programAddress !== BENCH_PROGRAM_ADDRESS) return null;
    let which: BenchInstruction;
    try {
      which = identifyBenchInstruction(instruction.data);
    } catch {
      return null;
    }
    const parse = PARSERS.get(which);
    if (!parse) return null;
    const metas = {
      programAddress: instruction.programAddress,
      accounts: instruction.accounts.map((address) => ({ address, role: 0 })),
      data: instruction.data,
    };
    try {
      return (
        parse(metas as never) as { accounts: { mint: { address: Address } } }
      ).accounts.mint.address;
    } catch {
      // Too few accounts for it.
      return null;
    }
  }

  test(
    "exactly the instructions of the three that name the token where the program has its mint",
    () => {
      fc.assert(
        fc.property(
          dlmmTransactions,
          fc.array(
            fc.oneof(
              fc
                .constantFrom(MINT, OTHER_MINT)
                .map((mint) => ranOther({ mint }).instruction),
              // Bench's instruction data sent to another program.
              fc.constantFrom(MINT).map((mint) => ({
                ...ranDlmmClaim(names, { mint }).instruction,
                programAddress: address(81),
              })),
              // One of the three with its accounts cut short of the mint.
              fc.constantFrom(MINT).map((mint) => {
                const { instruction } = ranDlmmCollect(names, { mint });
                return {
                  ...instruction,
                  accounts: instruction.accounts.slice(0, 4),
                };
              })
            ),
            { maxLength: 3 }
          ),
          fc.constantFrom(MINT, OTHER_MINT),
          (transaction, more, mint) => {
            const { instructions } = landedDlmm(transaction);
            const all = [...instructions, ...more];
            const expected = all.flatMap((instruction, at) =>
              parsedMint(instruction) === mint ? [at] : []
            );
            expect(benchInstructionsAt(all, mint).map(({ at }) => at)).toEqual(
              expected
            );
          }
        ),
        propertyOptions(200)
      );
    },
    SLOW
  );
});
