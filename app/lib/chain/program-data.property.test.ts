/**
 * Property tests of how a program's own `Program data:` lines are read from
 * a landed transaction's logs (program-data.ts), against a made-up runtime
 * (test-runtime.ts) that runs random trees of calls: Bench's program, an
 * attacker's that writes look-alikes of Bench's events and of the
 * runtime's own lines, and others, each writing whatever a program can.
 * What must hold (docs/docs-index.md, step 8, The reader):
 * - only the program's own frame counts: its lines are read, in order,
 *   and nobody else's, whatever they look like;
 * - logs cut off are marked not readable, and what came before the cut
 *   stands;
 * - frames that don't add up, or a frame that failed, are marked not
 *   readable.
 * No network:
 *   bun test --conditions=react-server app/lib/chain/program-data.property.test.ts
 */
import { describe, expect, test } from "bun:test";
import { getAddressDecoder, type Address } from "@solana/kit";
import fc from "fast-check";
import { BENCH_PROGRAM_ADDRESS } from "../../generated/bench";
import { TOKEN_PROGRAM_ADDRESS } from "../launch-addresses";
import { propertyOptions, propertyTimeout } from "../property-testing";
import { readProgramData } from "./program-data";
import {
  dataLine,
  logsOf,
  TRUNCATED,
  truncated,
  type Call,
} from "./test-runtime";

/** Generated call trees take a while on a busy machine: each test gets this long. */
const SLOW = propertyTimeout(30_000);

const addressOf = (byte: number): Address =>
  getAddressDecoder().decode(new Uint8Array(32).fill(byte));

const BENCH = BENCH_PROGRAM_ADDRESS;
const ATTACKER = addressOf(77);
const OTHER = addressOf(78);
const SYSTEM = "11111111111111111111111111111111" as Address;
const PROGRAMS = [BENCH, ATTACKER, OTHER, SYSTEM, TOKEN_PROGRAM_ADDRESS];

/** A line a program writes: its text, and its bytes where it is one piece of base64 after `Program data: `. */
type Line = { text: string; bytes: Uint8Array | null };
/** A call as generated: which program, and its lines and calls in order. */
type Spec = { program: Address; body: (Line | Spec)[] };

const bytesArb = fc.uint8Array({ minLength: 1, maxLength: 120 });

/** Text a program can put after `Program log: `, look-alikes of the runtime's own lines among it. */
const textArb = fc.oneof(
  fc.string({ maxLength: 30 }),
  fc
    .constantFrom(...PROGRAMS)
    .chain((program) =>
      fc.constantFrom(
        `Program ${program} invoke [1]`,
        `Program ${program} invoke [2]`,
        `Program ${program} success`,
        `Program ${program} failed: custom program error: 0x1`,
        TRUNCATED,
        `x\nProgram ${program} invoke [2]`,
        `Program ${program} success\n`
      )
    ),
  bytesArb.map((bytes) => dataLine(bytes))
);

/** Every kind of line a program can write in its own frame. */
const lineArb: fc.Arbitrary<Line> = fc.oneof(
  {
    weight: 3,
    arbitrary: bytesArb.map((bytes) => ({ text: dataLine(bytes), bytes })),
  },
  {
    weight: 2,
    arbitrary: textArb.map((text) => ({
      text: `Program log: ${text}`,
      bytes: null,
    })),
  },
  {
    weight: 1,
    arbitrary: fc
      .constantFrom(
        // Not one piece of base64: passed over.
        "Program data: ",
        "Program data: AAAA BBBB",
        "Program data: @@@@",
        "Program data: AAAA\nAAAA",
        `Program return: ${BENCH} AAAA`
      )
      .map((text) => ({ text, bytes: null })),
  }
);

const { spec: specArb } = fc.letrec<{ spec: Spec }>((tie) => ({
  spec: fc.record({
    program: fc.constantFrom(...PROGRAMS),
    body: fc.array(
      fc.oneof(
        { maxDepth: 3 },
        lineArb,
        tie("spec") as fc.Arbitrary<Line | Spec>
      ),
      { maxLength: 5 }
    ),
  }),
}));
const transactionArb = fc.array(specArb, { minLength: 1, maxLength: 4 });

const isLine = (part: Line | Spec): part is Line => "text" in part;

/** The calls as the runtime runs them. */
const toCall = (spec: Spec): Call => ({
  instruction: {
    programAddress: spec.program,
    accounts: [],
    data: new Uint8Array(),
  },
  body: spec.body.map((part) => (isLine(part) ? part.text : toCall(part))),
});

/** What `program` wrote as one piece of base64, with the place of each line in the logs. */
function writtenBy(specs: readonly Spec[], program: Address) {
  const { logMessages, own } = logsOf(specs.map(toCall));
  const lines: Line[] = [];
  const walk = (spec: Spec) => {
    for (const part of spec.body)
      if (isLine(part)) lines.push(part);
      else walk(part);
  };
  // `own` lists the lines in the order walked, which is the order of `lines`.
  specs.forEach(walk);
  const data = own
    .map((entry, at) => ({ ...entry, bytes: lines[at].bytes }))
    .filter((entry) => entry.program === program && entry.bytes !== null);
  return { logMessages, data };
}

/** The runtime's own lines, which open and close a frame: a program's never start like these. */
const OPENS = /^Program [1-9A-HJ-NP-Za-km-z]{32,44} invoke \[\d+\]$/;
const CLOSES = /^Program [1-9A-HJ-NP-Za-km-z]{32,44} success$/;

const bytesOf = (data: readonly { bytes: Uint8Array | null }[]) =>
  data.map(({ bytes }) => Array.from(bytes!));
const read = (logs: readonly string[], program: Address = BENCH) => {
  const result = readProgramData(logs, program);
  return {
    data: result.data.map((bytes) => Array.from(bytes)),
    readable: result.readable,
  };
};

describe("a program's own lines (readProgramData)", () => {
  test(
    "whole logs: exactly the program's own lines, in order, and nobody else's",
    () => {
      fc.assert(
        fc.property(
          transactionArb,
          fc.constantFrom(BENCH, ATTACKER),
          (specs, program) => {
            const { logMessages, data } = writtenBy(specs, program);
            expect(read(logMessages, program)).toEqual({
              data: bytesOf(data),
              readable: true,
            });
          }
        ),
        propertyOptions(400)
      );
    },
    SLOW
  );

  test(
    "logs cut off: not readable, and the lines before the cut stand",
    () => {
      fc.assert(
        fc.property(transactionArb, fc.nat(), (specs, pick) => {
          const { logMessages, data } = writtenBy(specs, BENCH);
          const kept = pick % (logMessages.length + 1);
          expect(read(truncated(logMessages, kept))).toEqual({
            data: bytesOf(data.filter(({ at }) => at < kept)),
            readable: false,
          });
          // Logs that end inside a frame without saying so: not readable either.
          if (kept > 0 && kept < logMessages.length) {
            const cut = logMessages.slice(0, kept);
            const open = cut.filter((line) => OPENS.test(line)).length;
            const closed = cut.filter((line) => CLOSES.test(line)).length;
            if (open > closed) expect(read(cut).readable).toBe(false);
          }
        }),
        propertyOptions(400)
      );
    },
    SLOW
  );

  test(
    "a frame that failed: not readable, and nothing after it is read",
    () => {
      fc.assert(
        fc.property(transactionArb, fc.nat(), (specs, pick) => {
          const { logMessages, data } = writtenBy(specs, BENCH);
          const closes = logMessages
            .map((line, at) => ({ line, at }))
            .filter(({ line }) => CLOSES.test(line));
          const { line, at } = closes[pick % closes.length];
          const failed = [...logMessages];
          failed[at] = line.replace(
            / success$/,
            " failed: custom program error: 0x0"
          );
          expect(read(failed)).toEqual({
            data: bytesOf(data.filter((entry) => entry.at < at)),
            readable: false,
          });
        }),
        propertyOptions(300)
      );
    },
    SLOW
  );

  test(
    "frames that don't add up: a frame's line missing, or a depth that skips, is never readable",
    () => {
      fc.assert(
        fc.property(
          transactionArb,
          fc.nat(),
          fc.constantFrom(
            "drop" as const,
            "deeper" as const,
            "shallower" as const
          ),
          (specs, pick, how) => {
            const { logMessages } = writtenBy(specs, BENCH);
            // The runtime's own lines: a program's never start like these.
            const frames = logMessages
              .map((line, at) => ({ line, at }))
              .filter(({ line }) => OPENS.test(line) || CLOSES.test(line));
            const { line, at } = frames[pick % frames.length];
            const changed = [...logMessages];
            if (how === "drop") changed.splice(at, 1);
            else {
              const depth = /invoke \[(\d+)\]$/.exec(line);
              if (!depth) changed.splice(at, 1);
              else
                changed[at] = line.replace(
                  /\[\d+\]$/,
                  `[${Number(depth[1]) + (how === "deeper" ? 1 : -1)}]`
                );
            }
            expect(read(changed).readable).toBe(false);
          }
        ),
        propertyOptions(400)
      );
    },
    SLOW
  );

  test(
    "whatever a program writes, its lines never open or close a frame",
    () => {
      fc.assert(
        fc.property(
          transactionArb,
          fc.array(textArb, { minLength: 1, maxLength: 6 }),
          (specs, texts) => {
            // The same transaction with an attacker's call in front that writes
            // look-alikes of every frame line and of Bench's event lines.
            const attacker: Spec = {
              program: ATTACKER,
              body: texts.map((text) => ({
                text: `Program log: ${text}`,
                bytes: null,
              })),
            };
            const plain = writtenBy(specs, BENCH);
            const loud = writtenBy([attacker, ...specs], BENCH);
            expect(read(loud.logMessages)).toEqual(read(plain.logMessages));
          }
        ),
        propertyOptions(300)
      );
    },
    SLOW
  );
});
