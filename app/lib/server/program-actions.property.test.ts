/**
 * Property tests of what Bench's program did for a token in a landed
 * transaction (program-actions.ts), over random transactions of Bench's
 * program and an attacker's (test-bench-runtime.ts), as a node gives them
 * whole, cut off, without logs or without instructions, or inconsistent.
 * What must hold (docs/docs-index.md, step 8, The reader):
 * - nothing is reported that didn't run: the actions are exactly the
 *   token's instructions of the four that the node lists, in order;
 * - an amount is the program's own: an event's from Bench's own frame, or
 *   what a collection's own transfers moved, and never a look-alike's;
 * - whole logs that agree with the instructions give every event; logs cut
 *   off give none but a collection's transfers; logs that say something
 *   else than the instructions make the transaction unreadable.
 * And a collection's amounts come from exactly one System transfer from
 * the SOL vault to `bench_fees` and the Token transfers into the
 * wrapped-SOL account, between the collection and Bench's next
 * instruction, with 0 < Bench's half <= what was claimed.
 * No network:
 *   bun test --conditions=react-server app/lib/server/program-actions.property.test.ts
 */
import "./test-env";
import { describe, expect, test } from "bun:test";
import type { Address } from "@solana/kit";
import fc from "fast-check";
import {
  BENCH_PROGRAM_ADDRESS,
  BenchInstruction,
  getFeesClaimedEventEncoder,
  getReseededEventEncoder,
  identifyBenchInstruction,
  parseClaimFeesInstruction,
  parseCollectFeesInstruction,
  parseReseedInstruction,
  parseWithdrawAllInstruction,
} from "../../generated/bench";
import { dataLine, instructionsOf, truncated } from "../chain/test-runtime";
import { TOKEN_2022_PROGRAM_ADDRESS } from "../launch-addresses";
import { propertyOptions, propertyTimeout } from "../property-testing";
import {
  benchEventsOf,
  benchInstructionsAt,
  collectionAmounts,
  readBenchActions,
} from "./program-actions";
import {
  ACCOUNTS,
  address,
  ranClaim,
  ranCollect,
  ranOther,
  ranPull,
  ranReseed,
  systemTransfer,
  tokenTransfer,
  tokenTransferChecked,
} from "./test-bench-actions";
import {
  benchTransactionArb,
  landedOf,
  MINT,
  OTHER_MINT,
  type BenchRun,
} from "./test-bench-runtime";
import type { BenchAction, WatchInstruction } from "./token-events-types";

/** Generated transactions take a while on a busy machine: each test gets this long. */
const SLOW = propertyTimeout(30_000);

const read = (
  transaction: {
    logMessages: readonly string[] | null;
    instructions: readonly WatchInstruction[] | null;
  },
  mint: Address = MINT
) => readBenchActions(transaction, { mint });

/** What a run is reported as where the logs don't give its event: only a collection keeps its amounts, from its transfers. */
const withoutEvent = (run: BenchRun): BenchAction => ({
  kind: run.kind,
  event: run.kind === "fees_collected" ? run.event : null,
});

describe("what Bench's program did for a token (readBenchActions)", () => {
  test(
    "whole logs: every instruction of the four with its own event, and nothing else",
    () => {
      fc.assert(
        fc.property(
          benchTransactionArb,
          fc.constantFrom(MINT, OTHER_MINT),
          (transaction, mint) => {
            const { logMessages, instructions, ran } = landedOf(
              transaction,
              mint
            );
            expect(read({ logMessages, instructions }, mint)).toEqual({
              actions: ran.map(({ kind, event }) => ({ kind, event })),
              unreadable: false,
            });
          }
        ),
        propertyOptions(300)
      );
    },
    SLOW
  );

  test(
    "logs cut off, or none: every instruction still, with no event but a collection's own transfers",
    () => {
      fc.assert(
        fc.property(
          benchTransactionArb,
          fc.nat(),
          fc.boolean(),
          (transaction, pick, none) => {
            const { logMessages, instructions, ran } = landedOf(
              transaction,
              MINT
            );
            const logs = none
              ? null
              : truncated(logMessages, pick % (logMessages.length + 1));
            expect(read({ logMessages: logs, instructions })).toEqual({
              actions: ran.map(withoutEvent),
              unreadable: false,
            });
          }
        ),
        propertyOptions(300)
      );
    },
    SLOW
  );

  test(
    "no instructions from the node: nothing is reported, and only whole logs without the token's events say that nothing ran",
    () => {
      fc.assert(
        fc.property(
          benchTransactionArb,
          fc.nat(),
          fc.constantFrom("whole", "cut", "none"),
          (transaction, pick, logs) => {
            const { logMessages, ran } = landedOf(transaction, MINT);
            const given =
              logs === "whole"
                ? logMessages
                : logs === "cut"
                  ? truncated(logMessages, pick % (logMessages.length + 1))
                  : null;
            expect(read({ logMessages: given, instructions: null })).toEqual({
              actions: [],
              unreadable: !(logs === "whole" && ran.length === 0),
            });
          }
        ),
        propertyOptions(300)
      );
    },
    SLOW
  );

  test(
    "a node that lists one of the four fewer or more than ran: unreadable, nothing reported that it doesn't list, no event from the logs",
    () => {
      fc.assert(
        fc.property(
          benchTransactionArb,
          fc.nat(),
          fc.boolean(),
          (transaction, pick, fewer) => {
            const { logMessages, instructions, ran } = landedOf(
              transaction,
              MINT
            );
            const listed = [...instructions];
            if (fewer) {
              if (ran.length === 0) return;
              listed.splice(ran[pick % ran.length].at, 1);
            } else {
              // An instruction of the four that left no event, listed between
              // two of the transaction's own. (Not inside another's calls: the
              // test helpers give every token the same vaults, where the chain
              // gives each its own, so a collection put there would take
              // another's transfers for its own.)
              const extra = [ranPull, ranReseed, ranClaim, ranCollect][
                pick % 4
              ]({
                mint: MINT,
                pulls: 1,
              }).instruction;
              const between = [0];
              for (const call of transaction.calls)
                between.push(between.at(-1)! + instructionsOf([call]).length);
              listed.splice(between[pick % between.length], 0, extra);
            }
            const result = read({ logMessages, instructions: listed });
            expect(result.unreadable).toBe(true);
            // Reported: exactly the four of the token that the node lists.
            const kinds = benchInstructionsAt(listed, MINT).map(
              ({ kind }) => kind
            );
            expect(result.actions.map(({ kind }) => kind)).toEqual(kinds);
            // An amount only where a collection's own transfers give it, and then the collection's own.
            const collections = ran
              .filter((run) => run.kind === "fees_collected")
              .map((run) => run.event);
            for (const action of result.actions)
              if (action.event) {
                expect(action.kind).toBe("fees_collected");
                expect(collections).toContainEqual(action.event);
              }
          }
        ),
        propertyOptions(300)
      );
    },
    SLOW
  );

  test(
    "an instruction that emitted no event, one too many, or one of another kind: unreadable, and no event from the logs",
    () => {
      fc.assert(
        fc.property(
          benchTransactionArb,
          fc.nat(),
          fc.constantFrom("none", "two", "another kind"),
          (transaction, pick, how) => {
            const { logMessages, instructions, ran } = landedOf(
              transaction,
              MINT
            );
            if (ran.length === 0) return;
            const run = ran[pick % ran.length];
            const logs = [...logMessages];
            // Its line gone, the same event once more right after it, or an
            // event of another of the four in its place.
            if (how === "none") logs.splice(run.line, 1);
            else if (how === "two")
              logs.splice(run.line + 1, 0, logs[run.line]);
            else
              logs[run.line] = dataLine(
                run.kind === "reseeded"
                  ? getFeesClaimedEventEncoder().encode({
                      mint: MINT,
                      owner: MINT,
                      feesClaimed: 2n,
                      benchFees: 1n,
                      paid: 1n,
                    })
                  : getReseededEventEncoder().encode({
                      mint: MINT,
                      tokensSold: 1n,
                      lamports: 1n,
                      restartLiquidity: 1n,
                    })
              );
            expect(read({ logMessages: logs, instructions })).toEqual({
              actions: ran.map(withoutEvent),
              unreadable: true,
            });
          }
        ),
        propertyOptions(300)
      );
    },
    SLOW
  );

  test(
    "in the pull watch's shape: readable only where every instruction came with its own event",
    () => {
      fc.assert(
        fc.property(
          benchTransactionArb,
          fc.nat(),
          fc.boolean(),
          (transaction, pick, cut) => {
            const { logMessages, instructions, ran } = landedOf(
              transaction,
              MINT
            );
            const logs = cut
              ? truncated(logMessages, pick % (logMessages.length + 1))
              : logMessages;
            const { events, readable } = benchEventsOf(
              { logMessages: logs, instructions },
              { mint: MINT }
            );
            const whole = !cut || ran.every((r) => r.kind === "fees_collected");
            expect(readable).toBe(whole);
            expect(events).toEqual(
              cut
                ? ran
                    .filter((r) => r.kind === "fees_collected")
                    .map((r) => r.event)
                : ran.map((r) => r.event)
            );
          }
        ),
        propertyOptions(200)
      );
    },
    SLOW
  );
});

describe("which of the four ran for a token (benchInstructionsAt)", () => {
  /** The four, by the generated client's names, each with its own parser. */
  const PARSERS = new Map<BenchInstruction, (instruction: never) => unknown>([
    [BenchInstruction.WithdrawAll, parseWithdrawAllInstruction as never],
    [BenchInstruction.Reseed, parseReseedInstruction as never],
    [BenchInstruction.ClaimFees, parseClaimFeesInstruction as never],
    [BenchInstruction.CollectFees, parseCollectFeesInstruction as never],
  ]);

  /** The token an instruction of the four names, read by the generated client's own parser; null for anything else. */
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
    "exactly the instructions of the four that name the token where the program has its mint",
    () => {
      fc.assert(
        fc.property(
          benchTransactionArb,
          fc.array(
            fc.oneof(
              fc
                .constantFrom(MINT, OTHER_MINT)
                .map((mint) => ranOther({ mint }).instruction),
              // Bench's instruction data sent to another program.
              fc.constantFrom(MINT).map((mint) => ({
                ...ranClaim({ mint }).instruction,
                programAddress: address(81),
              })),
              // One of the four with its accounts cut short.
              fc.constantFrom(MINT).map((mint) => {
                const { instruction } = ranCollect({ mint });
                return {
                  ...instruction,
                  accounts: instruction.accounts.slice(0, 3),
                };
              })
            ),
            { maxLength: 3 }
          ),
          fc.constantFrom(MINT, OTHER_MINT),
          (transaction, more, mint) => {
            const { instructions } = landedOf(transaction);
            const all = [...instructions, ...more];
            const expected = all.flatMap((instruction, at) =>
              parsedMint(instruction) === mint ? [at] : []
            );
            expect(benchInstructionsAt(all, mint).map(({ at }) => at)).toEqual(
              expected
            );
          }
        ),
        propertyOptions(300)
      );
    },
    SLOW
  );
});

describe("a collection's amounts from its own transfers (collectionAmounts)", () => {
  const { saleVault, pullWsol, benchFees } = ACCOUNTS;
  const STRANGER = address(90);
  const amount = fc.oneof(
    fc.bigInt({ min: 0n, max: 1_000n }),
    fc.bigInt({ min: 0n, max: (1n << 64n) - 1n })
  );

  /** What may stand between a collection and Bench's next instruction, and what it counts as. */
  type Placed = {
    instruction: WatchInstruction;
    fee?: bigint;
    bench?: bigint;
    unreadable?: boolean;
  };
  const between: fc.Arbitrary<Placed> = fc.oneof(
    // The fees into the wrapped-SOL account, by either Token transfer.
    {
      weight: 3,
      arbitrary: amount.map((a) => ({
        instruction: tokenTransferChecked(address(210), pullWsol, a),
        fee: a,
      })),
    },
    {
      weight: 1,
      arbitrary: amount.map((a) => ({
        instruction: tokenTransfer(address(210), pullWsol, a),
        fee: a,
      })),
    },
    // Bench's half.
    {
      weight: 3,
      arbitrary: amount.map((a) => ({
        instruction: systemTransfer(saleVault, benchFees, a),
        bench: a,
      })),
    },
    // Look-alikes, which count for nothing.
    {
      weight: 4,
      arbitrary: amount.chain((a) =>
        fc.constantFrom<Placed>(
          { instruction: systemTransfer(STRANGER, benchFees, a) },
          { instruction: systemTransfer(saleVault, STRANGER, a) },
          { instruction: systemTransfer(benchFees, saleVault, a) },
          { instruction: tokenTransfer(pullWsol, STRANGER, a) },
          { instruction: tokenTransfer(STRANGER, STRANGER, a, pullWsol) },
          {
            instruction: {
              ...tokenTransferChecked(STRANGER, pullWsol, a),
              programAddress: TOKEN_2022_PROGRAM_ADDRESS,
            },
          },
          {
            instruction: {
              ...systemTransfer(saleVault, benchFees, a),
              programAddress: STRANGER,
            },
          },
          {
            instruction: {
              ...systemTransfer(saleVault, benchFees, a),
              data: Uint8Array.of(3, 0, 0, 0, ...new Uint8Array(8)),
            },
          },
          {
            instruction: {
              programAddress: "11111111111111111111111111111111" as Address,
              accounts: [saleVault, benchFees],
              data: Uint8Array.of(2),
            },
          }
        )
      ),
    },
    // A transfer to the right account whose amount can't be read: nothing is guessed.
    {
      weight: 1,
      arbitrary: fc.constantFrom<Placed>(
        {
          instruction: {
            ...systemTransfer(saleVault, benchFees, 5n),
            data: systemTransfer(saleVault, benchFees, 5n).data.slice(0, 8),
          },
          unreadable: true,
        },
        {
          instruction: {
            ...tokenTransfer(address(210), pullWsol, 5n),
            data: tokenTransfer(address(210), pullWsol, 5n).data.slice(0, 5),
          },
          unreadable: true,
        }
      ),
    }
  );

  test(
    "exactly one transfer to bench_fees and the fees into the wrapped-SOL account, before Bench's next instruction; nothing guessed otherwise",
    () => {
      fc.assert(
        fc.property(
          fc.array(between, { maxLength: 8 }),
          fc.array(between, { maxLength: 4 }),
          fc.option(fc.constantFrom(MINT, OTHER_MINT), { nil: null }),
          (stretch, after, next) => {
            const collect = ranCollect({ mint: MINT }).instruction;
            // Bench's next instruction ends what the collection called; what
            // comes after it is another instruction's.
            const nextBench = next
              ? [ranClaim({ mint: next }).instruction]
              : [];
            const instructions = [
              systemTransfer(saleVault, benchFees, 1n),
              collect,
              ...stretch.map(({ instruction }) => instruction),
              ...nextBench,
              ...after.map(({ instruction }) => instruction),
            ];
            const counted = next ? stretch : [...stretch, ...after];
            const halves = counted
              .filter((one) => one.bench !== undefined)
              .map((one) => one.bench!);
            const fees = counted.reduce(
              (sum, one) => sum + (one.fee ?? 0n),
              0n
            );
            const result = collectionAmounts(instructions, 1);
            if (
              counted.some((one) => one.unreadable) ||
              halves.length !== 1 ||
              halves[0] === 0n ||
              fees < halves[0]
            )
              expect(result).toBeNull();
            else
              expect(result).toEqual({
                feesClaimed: fees,
                benchFees: halves[0],
                kept: fees - halves[0],
              });
            // Anything but a collection of Bench's program is none.
            expect(collectionAmounts(instructions, 0)).toBeNull();
            expect(
              collectionAmounts(instructions, instructions.length)
            ).toBeNull();
          }
        ),
        propertyOptions(500)
      );
    },
    SLOW
  );

  test(
    "a collection's own transfers, as the generated transactions make them, give its event's amounts",
    () => {
      fc.assert(
        fc.property(benchTransactionArb, (transaction) => {
          const { instructions, ran } = landedOf(transaction);
          for (const { event, at } of ran)
            if (event.kind === "fees_collected")
              expect(collectionAmounts(instructions, at)).toEqual({
                feesClaimed: event.feesClaimed,
                benchFees: event.benchFees,
                kept: event.kept,
              });
            else expect(collectionAmounts(instructions, at)).toBeNull();
        }),
        propertyOptions(200)
      );
    },
    SLOW
  );
});
