import "./test-env";
import { describe, expect, test } from "bun:test";
import {
  getAddressDecoder,
  type Address,
  type ReadonlyUint8Array,
} from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  getFeesCollectedEventEncoder,
  LAUNCHED_EVENT_DISCRIMINATOR,
} from "../../generated/bench";
import recorded from "./program-logs.fixture.json";
import { readBenchEvents, readProgramData } from "./program-logs";

/**
 * The logs in program-logs.fixture.json are four of Bench's transactions on
 * devnet, as the RPC returns them; their amounts are the ones
 * docs/docs-index.md records for steps 6 and 7.
 */
const TT10 = recorded.pull.mint as Address;
const TT15 = recorded.restart.mint as Address;

/** A distinct, valid address from a seed byte: another program. */
const program = (seed: number): Address =>
  getAddressDecoder().decode(new Uint8Array(32).fill(seed));
const OTHER = program(7);

const DATA = "Program data: ";
const base64 = (bytes: ReadonlyUint8Array | readonly number[]) =>
  Buffer.from(Uint8Array.from(bytes)).toString("base64");

/** A `fees_collected` event as Bench's program would log it. */
const collectedLine = (mint: Address, fees: bigint) =>
  DATA +
  base64(
    getFeesCollectedEventEncoder().encode({
      mint,
      feesClaimed: fees,
      benchFees: fees / 2n,
      kept: fees - fees / 2n,
    })
  );

/** The same logs as they read when `outer` calls the instruction through CPI. */
function under(outer: Address, logs: readonly string[]): string[] {
  const deeper = logs.map((line) =>
    line.replace(
      /^(Program \S+ invoke \[)(\d+)\]$/,
      (_, start: string, depth: string) => `${start}${Number(depth) + 1}]`
    )
  );
  return [
    `Program ${outer} invoke [1]`,
    ...deeper,
    `Program ${outer} consumed 9000 of 200000 compute units`,
    `Program ${outer} success`,
  ];
}

describe("Bench's events in recorded logs", () => {
  test("a pull: what it paid and which pull it was", () => {
    const { events, readable } = readBenchEvents(recorded.pull.logMessages);
    expect(readable).toBe(true);
    expect(events).toHaveLength(1);
    const [pulled] = events;
    if (pulled.kind !== "pulled") throw new Error("not a pull");
    // docs/docs-index.md, step 7: TT 10's third pull paid 4.245343629 SOL,
    // with no fees left to claim in it.
    expect(pulled).toMatchObject({
      mint: TT10,
      pulls: 3,
      paid: 4_245_343_629n,
      kept: 0n,
      feesClaimed: 0n,
      benchFees: 0n,
      restartPending: false,
    });
    expect(pulled.tokensSold).toBeGreaterThan(0n);
  });

  test("a fee claim: what the owner was paid", () => {
    // The 60,005 lamports that had waited since Bench's collection.
    expect(readBenchEvents(recorded.claim.logMessages)).toEqual({
      readable: true,
      events: [
        {
          kind: "fees_claimed",
          mint: TT10,
          feesClaimed: 0n,
          benchFees: 0n,
          paid: 60_005n,
        },
      ],
    });
  });

  test("a collection: the fees, Bench's half and the owner's", () => {
    expect(readBenchEvents(recorded.collection.logMessages)).toEqual({
      readable: true,
      events: [
        {
          kind: "fees_collected",
          mint: TT10,
          feesClaimed: 120_010n,
          benchFees: 60_005n,
          kept: 60_005n,
        },
      ],
    });
  });

  test("a restart from before DLMM Pro: its event is none of the three stored, and is passed over", () => {
    expect(readBenchEvents(recorded.restart.logMessages)).toEqual({
      events: [],
      readable: true,
    });
  });

  test("a pull's logs stay far below what Solana keeps", () => {
    const bytes = recorded.pull.logMessages.reduce(
      (sum, line) => sum + Buffer.byteLength(line),
      0
    );
    // `Pulled` is the pull's last line: past 10,000 bytes it would be lost.
    expect(bytes).toBeLessThan(6_000);
  });
});

describe("only the token asked for", () => {
  // The recorded collection, and one of another token's in the same
  // transaction.
  const both = [
    ...recorded.collection.logMessages,
    `Program ${BENCH_PROGRAM_ADDRESS} invoke [1]`,
    collectedLine(TT15, 2_000n),
    `Program ${BENCH_PROGRAM_ADDRESS} success`,
  ];

  test("a transaction with instructions for two tokens gives both events", () => {
    const { events, readable } = readBenchEvents(both);
    expect(readable).toBe(true);
    expect(events.map((event) => [event.kind, event.mint])).toEqual([
      ["fees_collected", TT10],
      ["fees_collected", TT15],
    ]);
  });

  test("with a mint, only that token's", () => {
    expect(
      readBenchEvents(both, { mint: TT15 }).events.map((event) => event.mint)
    ).toEqual([TT15]);
    expect(
      readBenchEvents(both, { mint: TT10 }).events.map((event) => event.kind)
    ).toEqual(["fees_collected"]);
    expect(readBenchEvents(both, { mint: program(9) })).toEqual({
      events: [],
      readable: true,
    });
  });
});

describe("whose line it is", () => {
  test("a look-alike in another program's frame is not Bench's event", () => {
    const logs = [
      `Program ${OTHER} invoke [1]`,
      "Program log: Instruction: Pretend",
      collectedLine(TT10, 1_000_000_000n),
      `Program ${OTHER} consumed 500 of 200000 compute units`,
      `Program ${OTHER} success`,
    ];
    expect(readBenchEvents(logs)).toEqual({ events: [], readable: true });
  });

  test("Bench called through another program: its event is read, the caller's look-alikes aren't", () => {
    const real = under(OTHER, recorded.collection.logMessages);
    // The caller prints a look-alike before the call and after it.
    const logs = [
      real[0],
      collectedLine(TT10, 5_000_000_000n),
      ...real.slice(1, -2),
      collectedLine(TT10, 7_000_000_000n),
      ...real.slice(-2),
    ];
    expect(readBenchEvents(logs)).toEqual({
      readable: true,
      events: [
        {
          kind: "fees_collected",
          mint: TT10,
          feesClaimed: 120_010n,
          benchFees: 60_005n,
          kept: 60_005n,
        },
      ],
    });
  });

  test("a log text that imitates a frame line opens no frame", () => {
    const logs = [
      `Program ${OTHER} invoke [1]`,
      // What a program logs always follows `Program log: `.
      `Program log: Program ${BENCH_PROGRAM_ADDRESS} invoke [2]`,
      "Program log: invoke [2]",
      collectedLine(TT10, 1_000_000_000n),
      `Program log: Program ${BENCH_PROGRAM_ADDRESS} success`,
      "Program log: success",
      `Program ${OTHER} success`,
    ];
    expect(readBenchEvents(logs)).toEqual({ events: [], readable: true });
  });

  test("a log text with a line break in it is one program's text", () => {
    const logs = [
      `Program ${OTHER} invoke [1]`,
      `Program log: hello\nProgram ${BENCH_PROGRAM_ADDRESS} invoke [2]\n${collectedLine(TT10, 1n)}`,
      collectedLine(TT10, 1_000_000_000n),
      `Program ${OTHER} success`,
    ];
    expect(readBenchEvents(logs)).toEqual({ events: [], readable: true });
  });

  test("a line after Bench's frame has closed isn't Bench's", () => {
    const logs = [
      `Program ${OTHER} invoke [1]`,
      `Program ${BENCH_PROGRAM_ADDRESS} invoke [2]`,
      `Program ${BENCH_PROGRAM_ADDRESS} success`,
      collectedLine(TT10, 1_000_000_000n),
      `Program ${OTHER} success`,
    ];
    expect(readBenchEvents(logs)).toEqual({ events: [], readable: true });
  });

  test("another program address as Bench's (a local build) is honoured", () => {
    const logs = [
      `Program ${OTHER} invoke [1]`,
      collectedLine(TT10, 10n),
      `Program ${OTHER} success`,
    ];
    expect(readBenchEvents(logs, { programAddress: OTHER }).events).toEqual([
      {
        kind: "fees_collected",
        mint: TT10,
        feesClaimed: 10n,
        benchFees: 5n,
        kept: 5n,
      },
    ]);
    // And Bench's real frames are then somebody else's.
    expect(
      readBenchEvents(recorded.collection.logMessages, {
        programAddress: OTHER,
      })
    ).toEqual({ events: [], readable: true });
  });
});

describe("what isn't one of the stored events", () => {
  const inBench = (...lines: string[]) => [
    `Program ${BENCH_PROGRAM_ADDRESS} invoke [1]`,
    ...lines,
    `Program ${BENCH_PROGRAM_ADDRESS} success`,
  ];

  test("Bench's other events are passed over", () => {
    const launched =
      DATA + base64([...LAUNCHED_EVENT_DISCRIMINATOR, ...new Uint8Array(96)]);
    expect(readBenchEvents(inBench(launched))).toEqual({
      events: [],
      readable: true,
    });
  });

  test("a line of several pieces, or one that isn't base64, is passed over", () => {
    const [, piece] = collectedLine(TT10, 10n).split(DATA);
    expect(
      readBenchEvents(
        inBench(`${DATA}${piece} ${piece}`, `${DATA}not base64!`, DATA)
      )
    ).toEqual({ events: [], readable: true });
  });

  test("a stored event in another shape than this client knows: nothing is trusted", () => {
    const whole = collectedLine(TT10, 10n).slice(DATA.length);
    const shorter = base64(Buffer.from(whole, "base64").subarray(0, 40));
    const longer = base64([...Buffer.from(whole, "base64"), 0]);
    for (const line of [shorter, longer])
      expect(
        readBenchEvents(inBench(collectedLine(TT10, 4n), DATA + line))
      ).toEqual({
        // What was read before it stands.
        events: [
          {
            kind: "fees_collected",
            mint: TT10,
            feesClaimed: 4n,
            benchFees: 2n,
            kept: 2n,
          },
        ],
        readable: false,
      });
  });
});

describe("logs that can't be read whole", () => {
  const logs = recorded.pull.logMessages;
  const eventAt = logs.findIndex((line) => line.startsWith(DATA));

  test("cut off before the event: no event, and not readable", () => {
    expect(
      readBenchEvents([...logs.slice(0, eventAt), "Log truncated"])
    ).toEqual({ events: [], readable: false });
  });

  test("cut off after the event: the event stands, and still not readable", () => {
    const { events, readable } = readBenchEvents([
      ...logs.slice(0, eventAt + 1),
      "Log truncated",
    ]);
    expect(readable).toBe(false);
    expect(events.map((event) => event.kind)).toEqual(["pulled"]);
  });

  test("ending inside a frame without saying so", () => {
    expect(readBenchEvents(logs.slice(0, eventAt)).readable).toBe(false);
    expect(readBenchEvents(logs.slice(0, -1)).readable).toBe(false);
  });

  test("a depth that skips a frame", () => {
    expect(
      readBenchEvents([
        `Program ${OTHER} invoke [1]`,
        `Program ${BENCH_PROGRAM_ADDRESS} invoke [3]`,
        collectedLine(TT10, 10n),
      ])
    ).toEqual({ events: [], readable: false });
    expect(
      readBenchEvents([`Program ${BENCH_PROGRAM_ADDRESS} invoke [2]`])
    ).toEqual({ events: [], readable: false });
  });

  test("a frame closed by another program, or closed twice", () => {
    expect(
      readBenchEvents([
        `Program ${OTHER} invoke [1]`,
        `Program ${BENCH_PROGRAM_ADDRESS} success`,
      ]).readable
    ).toBe(false);
    expect(
      readBenchEvents([
        `Program ${OTHER} invoke [1]`,
        `Program ${OTHER} success`,
        `Program ${OTHER} success`,
      ]).readable
    ).toBe(false);
  });

  test("a failed frame: these aren't the logs of a transaction that landed", () => {
    expect(
      readBenchEvents([
        `Program ${BENCH_PROGRAM_ADDRESS} invoke [1]`,
        collectedLine(TT10, 10n),
        `Program ${BENCH_PROGRAM_ADDRESS} failed: custom program error: 0x1770`,
      ]).readable
    ).toBe(false);
  });

  test("no logs at all read as no events", () => {
    expect(readBenchEvents([])).toEqual({ events: [], readable: true });
  });
});

describe("the program's own lines, as bytes", () => {
  const logs = recorded.pull.logMessages;
  const at = logs.findIndex((line) => line.startsWith(DATA));

  test("a recorded pull: its one event line, as the node gave it", () => {
    const { data, readable } = readProgramData(logs);
    expect(readable).toBe(true);
    expect(data.map((bytes) => base64(bytes))).toEqual([
      logs[at].slice(DATA.length),
    ]);
  });

  test("Bench's other events too, and nobody else's lines", () => {
    const launched = base64([
      ...LAUNCHED_EVENT_DISCRIMINATOR,
      ...new Uint8Array(96),
    ]);
    // Another program calls Bench, and prints both lines again itself.
    const wrapped = under(OTHER, [
      `Program ${BENCH_PROGRAM_ADDRESS} invoke [1]`,
      DATA + launched,
      collectedLine(TT10, 10n),
      `Program ${BENCH_PROGRAM_ADDRESS} success`,
      DATA + launched,
      collectedLine(TT10, 10n),
    ]);
    const own = readProgramData(wrapped);
    expect(own.readable).toBe(true);
    expect(own.data.map((bytes) => base64(bytes))).toEqual([
      launched,
      collectedLine(TT10, 10n).slice(DATA.length),
    ]);
    // Asked for the other program's lines, it is the other two.
    expect(readProgramData(wrapped, OTHER).data).toHaveLength(2);
  });

  test("cut-off logs give what was read before, marked", () => {
    expect(readProgramData([...logs.slice(0, at), "Log truncated"])).toEqual({
      data: [],
      readable: false,
    });
    const after = readProgramData([...logs.slice(0, at + 1), "Log truncated"]);
    expect(after.readable).toBe(false);
    expect(after.data).toHaveLength(1);
  });
});
