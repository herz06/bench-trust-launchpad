/**
 * launch-steps.ts against three builds' launch steps: today's order is the
 * generated client's (its parsers name the accounts in order), the last
 * build's is today's without the fill book, and the oldest build's is
 * written out below from its interface file. No network:
 *   bun test --conditions=react-server app/lib/dlmm/launch-steps.test.ts
 */
import { describe, expect, test } from "bun:test";
import { AccountRole, address, type ReadonlyUint8Array } from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  DLMM_CREATE_POOL_DISCRIMINATOR,
  DLMM_LAUNCH_DISCRIMINATOR,
  parseDlmmCreatePoolInstruction,
  parseDlmmLaunchInstruction,
} from "../../generated/bench";
import {
  LAUNCH_ACCOUNTS,
  LAUNCH_FILL_BOOK_AT,
  LAUNCH_STEP_ACCOUNTS,
  launchStepAccount,
  OLDEST_LAUNCH_STEP_ACCOUNTS,
  type LaunchStep,
} from "./launch-steps";

/**
 * The oldest build's two steps, as its interface file named their accounts
 * (the program's IDL as devnet ran it from 2026-11-24 until release B's
 * upgrade; TT 35 and TT 36 launched with it), in the generated client's
 * spelling.
 */
const OLDEST = {
  createPool: [
    "payer",
    "global",
    "dlmmSettings",
    "tokenState",
    "dlmmPool",
    "mint",
    "wsolMint",
    "launchPayer",
    "tokenVault",
    "launchTokens",
    "launchWsol",
    "positionNftMint",
    "positionNftAccount",
    "position",
    "pool",
    "oracle",
    "reserveX",
    "reserveY",
    "tickArrayLower",
    "tickArrayUpper",
    "poolAuthority",
    "dlmmEventAuthority",
    "dlmmProgram",
    "tokenProgram",
    "token2022Program",
    "associatedTokenProgram",
    "systemProgram",
    "eventAuthority",
    "program",
  ],
  launch: [
    "payer",
    "global",
    "tokenState",
    "dlmmPool",
    "launchRecord",
    "mint",
    "wsolMint",
    "tokenVault",
    "saleVault",
    "payoutVault",
    "launchPayer",
    "launchWsol",
    "pool",
    "oracle",
    "reserveX",
    "reserveY",
    "position",
    "positionNftAccount",
    "tickArrayLower",
    "tickArrayUpper",
    "bitmapExtension",
    "poolAuthority",
    "dlmmEventAuthority",
    "dlmmProgram",
    "memoProgram",
    "tokenProgram",
    "systemProgram",
    "eventAuthority",
    "program",
  ],
};

/** Today's order of a step's accounts, as the generated client's parser names them. */
function todaysNames(
  parse: (instruction: {
    programAddress: typeof BENCH_PROGRAM_ADDRESS;
    accounts: { address: ReturnType<typeof address>; role: AccountRole }[];
    data: ReadonlyUint8Array;
  }) => { accounts: Record<string, unknown> },
  data: ReadonlyUint8Array,
  count: number
): string[] {
  const accounts = Array.from({ length: count }, () => ({
    address: address("11111111111111111111111111111111"),
    role: AccountRole.READONLY,
  }));
  return Object.keys(
    parse({ programAddress: BENCH_PROGRAM_ADDRESS, accounts, data }).accounts
  );
}

const TODAY = {
  // The first step's data: its tag and the rent budget (a u64).
  createPool: todaysNames(
    parseDlmmCreatePoolInstruction,
    Uint8Array.from([...DLMM_CREATE_POOL_DISCRIMINATOR, ...new Uint8Array(8)]),
    LAUNCH_STEP_ACCOUNTS
  ),
  launch: todaysNames(
    parseDlmmLaunchInstruction,
    Uint8Array.from(DLMM_LAUNCH_DISCRIMINATOR),
    LAUNCH_ACCOUNTS
  ),
};

/** The last build's (release B's) two steps: today's, the launch without the close's fill book. */
const LAST = {
  createPool: TODAY.createPool,
  launch: TODAY.launch.filter((name) => name !== "fillBook"),
};

const STEPS = ["createPool", "launch"] as const;
const STEP: Record<(typeof STEPS)[number], LaunchStep> = {
  createPool: "create-pool",
  launch: "launch",
};
const isSystemProgram = (name: string) => name === "systemProgram";
const placeIn = (names: string[], at: number, step: (typeof STEPS)[number]) =>
  launchStepAccount(names, at, STEP[step], isSystemProgram);

describe("the three builds' launch steps", () => {
  test("today's pool's creation names 28 accounts, its launch 29: the close's fill book at 26, right after the System Program; no global settings", () => {
    expect(TODAY.createPool).toHaveLength(LAUNCH_STEP_ACCOUNTS);
    expect(TODAY.launch).toHaveLength(LAUNCH_ACCOUNTS);
    expect(TODAY.launch[LAUNCH_FILL_BOOK_AT]).toBe("fillBook");
    expect(TODAY.launch[LAUNCH_FILL_BOOK_AT - 1]).toBe("systemProgram");
    expect(TODAY.createPool).not.toContain("fillBook");
    for (const step of STEPS) expect(TODAY[step]).not.toContain("global");
  });

  test("the last build's named 28 each, and the oldest build's 29: the payer, the global settings at 1, then the last build's in its order, the System Program at 26", () => {
    for (const step of STEPS) {
      expect(LAST[step]).toHaveLength(LAUNCH_STEP_ACCOUNTS);
      expect(OLDEST[step]).toHaveLength(OLDEST_LAUNCH_STEP_ACCOUNTS);
      expect(OLDEST[step]).toEqual([
        LAST[step][0],
        "global",
        ...LAST[step].slice(1),
      ]);
      expect(OLDEST[step][26]).toBe("systemProgram");
    }
  });
});

describe("an account at today's place (launchStepAccount)", () => {
  test("from a step of any build, every place: the same account; the fill book only in today's launch, and never the global settings", () => {
    for (const step of STEPS)
      for (let at = 0; at < TODAY[step].length; at++) {
        const expected = TODAY[step][at];
        const before = expected === "fillBook" ? null : expected;
        expect([step, at, placeIn(TODAY[step], at, step)]).toEqual([
          step,
          at,
          expected,
        ]);
        expect([step, at, placeIn(LAST[step], at, step)]).toEqual([
          step,
          at,
          before,
        ]);
        expect([step, at, placeIn(OLDEST[step], at, step)]).toEqual([
          step,
          at,
          before,
        ]);
      }
  });

  test("the places today's readers take, in every build: the launch record, the launch payer, the mint", () => {
    // app/lib/server/token-events.ts: DLMM_LAUNCH_RECORD_AT;
    // app/lib/chain/dlmm-swaps.ts: the launch payer; scripts/lib/
    // dlmm-devnet.ts: the mint in either step.
    for (const names of [TODAY.launch, LAST.launch, OLDEST.launch])
      expect([3, 9, 4].map((at) => placeIn(names, at, "launch"))).toEqual([
        "launchRecord",
        "launchPayer",
        "mint",
      ]);
    for (const names of [TODAY.createPool, LAST.createPool, OLDEST.createPool])
      expect(placeIn(names, 4, "createPool")).toBe("mint");
  });

  test("addresses: the System Program at 26 marks the oldest build, which a fill book there never is", () => {
    const named = (names: string[]) =>
      names.map((name) =>
        name === "systemProgram" ? "11111111111111111111111111111111" : name
      );
    expect(launchStepAccount(named(OLDEST.launch), 3, "launch")).toBe(
      "launchRecord"
    );
    expect(launchStepAccount(named(TODAY.launch), 3, "launch")).toBe(
      "launchRecord"
    );
    expect(
      launchStepAccount(named(TODAY.launch), LAUNCH_FILL_BOOK_AT, "launch")
    ).toBe("fillBook");
    expect(launchStepAccount(named(OLDEST.createPool), 4, "create-pool")).toBe(
      "mint"
    );
  });

  test("a list of another length is no launch step of any build, a launch's list read as a pool's creation is none, and a place past its end is nothing", () => {
    for (const length of [0, 1, 27, 30, 36])
      for (const step of ["create-pool", "launch"] as const)
        expect(
          launchStepAccount(
            Array.from({ length }, (_, at) => at),
            3,
            step
          )
        ).toBeNull();
    expect(placeIn(TODAY.launch, 4, "createPool")).toBeNull();
    for (const step of STEPS) {
      expect(placeIn(TODAY[step], TODAY[step].length, step)).toBeNull();
      expect(placeIn(LAST[step], TODAY[step].length, step)).toBeNull();
      expect(placeIn(OLDEST[step], TODAY[step].length, step)).toBeNull();
    }
  });
});
