/**
 * Property tests of Bench's own events read from a landed transaction's
 * logs (program-logs.ts), over random transactions of Bench's program and
 * an attacker's that writes look-alikes of Bench's events
 * (test-bench-runtime.ts). What must hold (docs/docs-index.md, step 8, The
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
import { dataLine, truncated } from "../chain/test-runtime";
import { propertyOptions, propertyTimeout } from "../property-testing";
import { readBenchEvents } from "./program-logs";
import { benchTransactionArb, landedOf } from "./test-bench-runtime";
import { dlmmNames } from "./test-dlmm-actions";
import {
  dlmmTransactionArb,
  landedDlmm,
  MINT,
  OTHER_MINT,
} from "./test-dlmm-runtime";

/** Generated transactions take a while on a busy machine: each test gets this long. */
const SLOW = propertyTimeout(30_000);

/** The four events the reader stores, with the size the program's IDL gives each. */
const SHAPES = [
  {
    discriminator: PULLED_EVENT_DISCRIMINATOR,
    size: getPulledEventDecoder().fixedSize,
  },
  {
    discriminator: RESEEDED_EVENT_DISCRIMINATOR,
    size: getReseededEventDecoder().fixedSize,
  },
  {
    discriminator: FEES_CLAIMED_EVENT_DISCRIMINATOR,
    size: getFeesClaimedEventDecoder().fixedSize,
  },
  {
    discriminator: FEES_COLLECTED_EVENT_DISCRIMINATOR,
    size: getFeesCollectedEventDecoder().fixedSize,
  },
];

describe("Bench's own events (readBenchEvents)", () => {
  test(
    "whole logs: exactly the events Bench's instructions emitted, in order, and no look-alike",
    () => {
      fc.assert(
        fc.property(benchTransactionArb, (transaction) => {
          const { logMessages, ran } = landedOf(transaction);
          expect(readBenchEvents(logMessages)).toEqual({
            events: ran.map(({ event }) => event),
            readable: true,
          });
          // With a token: only its own.
          for (const mint of [MINT, OTHER_MINT])
            expect(readBenchEvents(logMessages, { mint })).toEqual({
              events: ran
                .filter((run) => run.mint === mint)
                .map(({ event }) => event),
              readable: true,
            });
        }),
        propertyOptions(300)
      );
    },
    SLOW
  );

  test(
    "logs cut off: not readable, and the events before the cut stand",
    () => {
      fc.assert(
        fc.property(benchTransactionArb, fc.nat(), (transaction, pick) => {
          const { logMessages, ran } = landedOf(transaction, MINT);
          const kept = pick % (logMessages.length + 1);
          expect(
            readBenchEvents(truncated(logMessages, kept), { mint: MINT })
          ).toEqual({
            events: ran
              .filter((run) => run.line < kept)
              .map(({ event }) => event),
            readable: false,
          });
        }),
        propertyOptions(300)
      );
    },
    SLOW
  );

  test(
    "Bench's event in another shape ends the reading: not readable, nothing of it or after it",
    () => {
      fc.assert(
        fc.property(
          benchTransactionArb,
          fc.nat(),
          fc.constantFrom(...SHAPES),
          // Shorter and longer than the event, every length alike.
          fc
            .integer({ min: 0, max: 200 })
            .chain((length) =>
              fc.uint8Array({ minLength: length, maxLength: length })
            ),
          (transaction, pick, shape, rest) => {
            const { logMessages, ran } = landedOf(transaction);
            if (ran.length === 0) return;
            // One of its instructions emits one of the four events with a size
            // this client doesn't know (another version of the program).
            const changed = ran[pick % ran.length];
            const bytes = Uint8Array.from([...shape.discriminator, ...rest]);
            fc.pre(bytes.length !== shape.size);
            const logs = [...logMessages];
            logs[changed.line] = dataLine(bytes);
            expect(readBenchEvents(logs)).toEqual({
              events: ran
                .filter((run) => run.line < changed.line)
                .map(({ event }) => event),
              readable: false,
            });
          }
        ),
        propertyOptions(300)
      );
    },
    SLOW
  );

  test(
    "the look-alikes are events: one put on the line of a run's own event, of its kind and token, is read in its place",
    () => {
      const options = propertyOptions(300);
      let tried = 0;
      fc.assert(
        fc.property(benchTransactionArb, fc.nat(), (transaction, pick) => {
          const { logMessages, ran } = landedOf(transaction);
          // A run, and a look-alike in an attacker's frame of the same kind
          // and token: what the first property says is never read.
          const pairs = ran.flatMap((run) =>
            logMessages
              .filter((line) => {
                const like = transaction.lookAlikes.get(line);
                return like?.kind === run.kind && like.mint === run.mint;
              })
              .map((line) => ({ run, line }))
          );
          if (pairs.length === 0) return;
          tried++;
          const { run, line } = pairs[pick % pairs.length];
          const logs = [...logMessages];
          logs[run.line] = line;
          expect(readBenchEvents(logs)).toEqual({
            events: ran.map((other) =>
              other === run ? transaction.lookAlikes.get(line)! : other.event
            ),
            readable: true,
          });
        }),
        options
      );
      // So the look-alikes the first property passes over are there: in
      // one transaction in ten at least.
      expect(tried * 10 >= options.numRuns!).toBe(true);
    },
    SLOW
  );
});

/** Transactions with DLMM Pro's instructions and no DAMM v2 instruction. */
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
