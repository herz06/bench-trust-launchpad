import { describe, expect, test } from "bun:test";
import { BENCH_PROGRAM_ADDRESS } from "../../generated/bench";
import { addressOf } from "../portfolio/test-history";
import recorded from "../server/program-logs.fixture.json";
import { readProgramData } from "./program-data";

/**
 * program-data.ts: a program's own `Program data:` lines. The walk through
 * the frames is held line by line by program-logs.test.ts, which reads
 * Bench's events with it on the server; here, that the browser's import
 * reads recorded logs as the server's does.
 */

const OTHER = addressOf(7, 1);

describe("a program's own lines", () => {
  test("a recorded pull: Bench's one line, its `Pulled` event, and the logs whole", () => {
    const { data, readable } = readProgramData(recorded.pull.logMessages);
    expect(readable).toBe(true);
    expect(data).toHaveLength(1);
    // The default is Bench's program.
    expect(
      readProgramData(recorded.pull.logMessages, BENCH_PROGRAM_ADDRESS)
    ).toEqual({ data, readable });
  });

  test("another program's frame: none of its lines are Bench's", () => {
    expect(
      readProgramData([
        `Program ${OTHER} invoke [1]`,
        "Program data: AQID",
        `Program ${OTHER} success`,
      ])
    ).toEqual({ data: [], readable: true });
    expect(
      readProgramData(
        [
          `Program ${OTHER} invoke [1]`,
          "Program data: AQID",
          `Program ${OTHER} success`,
        ],
        OTHER
      )
    ).toEqual({ data: [Uint8Array.of(1, 2, 3)], readable: true });
  });

  test("logs cut off, or frames that don't add up: what came before, and not readable", () => {
    const frame = [`Program ${OTHER} invoke [1]`, "Program data: AQID"];
    expect(readProgramData([...frame, "Log truncated"], OTHER)).toEqual({
      data: [Uint8Array.of(1, 2, 3)],
      readable: false,
    });
    expect(readProgramData(frame, OTHER).readable).toBe(false);
    expect(
      readProgramData([`Program ${OTHER} invoke [2]`], OTHER).readable
    ).toBe(false);
  });
});
