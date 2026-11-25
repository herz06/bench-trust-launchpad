/**
 * Property tests of Bench's own events read from a landed transaction's
 * logs (program-logs.ts), over random transactions of Bench's program and
 * an attacker's that writes look-alikes of Bench's events
 * (test-dlmm-runtime.ts). What must hold (docs/docs-index.md, step 8, The
 * reader):
 * - an event counts only from Bench's own frame: whole logs give exactly
 *   the events Bench's instructions emitted, in order, with their amounts,
 *   and no look-alike;
 * - with a token, only that token's events;
 * - logs cut off are marked not readable, and the events before the cut
 *   stand;
 * - Bench's event in another shape than this client knows (another size)
 *   ends the reading: nothing of it or after it is trusted;
 * - the look-alikes are events: what keeps one out is where it is written,
 *   since on the line of a run's own event it is read in its place.
 * No network:
 *   bun test --conditions=react-server app/lib/server/program-logs.property.test.ts
 */
import "./test-env";
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { truncated } from "../chain/test-runtime";
import { propertyOptions, propertyTimeout } from "../property-testing";
import { readBenchEvents } from "./program-logs";
import { dlmmNames } from "./test-dlmm-actions";
import {
  dlmmTransactionArb,
  landedDlmm,
  MINT,
  OTHER_MINT,
} from "./test-dlmm-runtime";

/** Generated transactions take a while on a busy machine: each test gets this long. */
const SLOW = propertyTimeout(30_000);

/** Transactions with DLMM Pro's instructions. */
const dlmmTransactions = dlmmTransactionArb(await dlmmNames());

describe("DLMM Pro's transactions (readBenchEvents)", () => {
  test(
    "whole logs: none of the four, whatever look-alikes other programs write; cut off: not readable, and none either",
    () => {
      fc.assert(
        fc.property(dlmmTransactions, fc.nat(), (transaction, pick) => {
          const { logMessages } = landedDlmm(transaction);
          // DLMM Pro's instructions write their events as calls of the
          // program to itself, never as lines of their own.
          for (const mint of [undefined, MINT, OTHER_MINT])
            expect(readBenchEvents(logMessages, { mint })).toEqual({
              events: [],
              readable: true,
            });
          const kept = pick % (logMessages.length + 1);
          expect(
            readBenchEvents(truncated(logMessages, kept), { mint: MINT })
          ).toEqual({ events: [], readable: false });
        }),
        propertyOptions(300)
      );
    },
    SLOW
  );
});
