/**
 * Property tests of what Bench's program did for a token (program-actions.ts)
 * where DLMM Pro's instructions run beside DAMM v2's, over random
 * transactions (test-dlmm-runtime.ts): DAMM v2's instructions and an
 * attacker's as test-bench-runtime.ts makes them, with DLMM Pro's three put
 * between them, some called by the attacker's program among look-alikes of
 * Bench's events, and now and then a DLMM Pro instruction's call to itself
 * spoiled. As a node gives them whole, cut off, without logs or without
 * instructions. What must hold:
 * - a DLMM Pro instruction's amounts are its own call's event, however the
 *   logs look, and never a look-alike's;
 * - a spoiled call gives that instruction no event and makes the
 *   transaction unreadable, and changes nothing else;
 * - DAMM v2's instructions read exactly as they do without DLMM Pro's;
 * - without instructions, logs that show Bench's program calling itself
 *   don't say that nothing ran.
 * No network:
 *   bun test --conditions=react-server app/lib/server/program-actions.dlmm.property.test.ts
 */
import "./test-env";
import { describe, expect, test } from "bun:test";
import type { Address } from "@solana/kit";
import fc from "fast-check";
import { truncated } from "../chain/test-runtime";
import { propertyOptions, propertyTimeout } from "../property-testing";
import { benchEventsOf, readBenchActions } from "./program-actions";
import { landedOf, MINT, OTHER_MINT } from "./test-bench-runtime";
import { dlmmNames } from "./test-dlmm-actions";
import {
  landedMixed,
  mixedTransactionArb,
  type MixedRun,
} from "./test-dlmm-runtime";
import type { BenchAction, WatchInstruction } from "./token-events-types";

/** Generated transactions take a while on a busy machine: each test gets this long. */
const SLOW = propertyTimeout(60_000);

const names = await dlmmNames();
const transactions = mixedTransactionArb(names);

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
