/**
 * launch-steps.ts against both builds' launch steps: today's order is the
 * generated client's (its parsers name the accounts in order), the
 * previous build's is written out below from its interface file. No
 * network:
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
  LAUNCH_STEP_ACCOUNTS,
  launchStepAccount,
  PREVIOUS_LAUNCH_STEP_ACCOUNTS,
} from "./launch-steps";

/**
 * The previous build's two steps, as its interface file named their
 * accounts (the program's IDL as devnet ran it from 2026-11-24 until the
 * upgrade; TT 35 and TT 36 launched with it), in the generated client's
 * spelling.
 */
const PREVIOUS = {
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
  data: ReadonlyUint8Array
): string[] {
  const accounts = Array.from({ length: LAUNCH_STEP_ACCOUNTS }, () => ({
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
    Uint8Array.from([...DLMM_CREATE_POOL_DISCRIMINATOR, ...new Uint8Array(8)])
  ),
  launch: todaysNames(
    parseDlmmLaunchInstruction,
    Uint8Array.from(DLMM_LAUNCH_DISCRIMINATOR)
  ),
};

const STEPS = ["createPool", "launch"] as const;

describe("the two builds' launch steps", () => {
  test("today's name 28 accounts each, in the generated client's order, and no global settings", () => {
    for (const step of STEPS) {
      expect(TODAY[step]).toHaveLength(LAUNCH_STEP_ACCOUNTS);
      expect(TODAY[step]).not.toContain("global");
    }
  });

  test("the previous build's named 29: the payer, the global settings at 1, then today's in today's order", () => {
    for (const step of STEPS) {
      expect(PREVIOUS[step]).toHaveLength(PREVIOUS_LAUNCH_STEP_ACCOUNTS);
      expect(PREVIOUS[step]).toEqual([
        TODAY[step][0],
        "global",
        ...TODAY[step].slice(1),
      ]);
    }
  });
});

describe("an account at today's place (launchStepAccount)", () => {
  test("from a step of either build, every place: the same account, never the global settings", () => {
    for (const step of STEPS)
      for (let at = 0; at < LAUNCH_STEP_ACCOUNTS; at++) {
        expect([step, at, launchStepAccount(TODAY[step], at)]).toEqual([
          step,
          at,
          TODAY[step][at],
        ]);
        expect([step, at, launchStepAccount(PREVIOUS[step], at)]).toEqual([
          step,
          at,
          TODAY[step][at],
        ]);
      }
  });

  test("the places today's readers take, in both builds: the launch record, the launch payer, the mint", () => {
    // app/lib/server/token-events.ts: DLMM_LAUNCH_RECORD_AT;
    // app/lib/chain/dlmm-swaps.ts: the launch payer; scripts/lib/
    // dlmm-devnet.ts: the mint in either step.
    for (const names of [TODAY.launch, PREVIOUS.launch])
      expect([3, 9, 4].map((at) => launchStepAccount(names, at))).toEqual([
        "launchRecord",
        "launchPayer",
        "mint",
      ]);
    for (const names of [TODAY.createPool, PREVIOUS.createPool])
      expect(launchStepAccount(names, 4)).toBe("mint");
  });

  test("a list of another length is no launch step of either build, and a place past its end is nothing", () => {
    for (const length of [0, 1, 27, 30, 36])
      expect(
        launchStepAccount(
          Array.from({ length }, (_, at) => at),
          3
        )
      ).toBeNull();
    expect(launchStepAccount(TODAY.launch, LAUNCH_STEP_ACCOUNTS)).toBeNull();
    expect(launchStepAccount(PREVIOUS.launch, LAUNCH_STEP_ACCOUNTS)).toBeNull();
  });
});
