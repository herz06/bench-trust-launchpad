/**
 * launch-steps.ts against four builds' launch steps: today's order is the
 * generated client's (its parsers name the accounts in order); the fill
 * build's is today's launch and the pool's creation from before Bench's
 * config, written out below from its interface file; release B's is the
 * fill build's without the fill book; and the oldest build's is written out
 * below from its interface file. No network:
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
import { WSOL_MINT_ADDRESS } from "../launch-addresses";
import {
  CREATE_POOL_WSOL_MINT_AT,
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

/**
 * The pool's creation as the builds before Bench's config named its
 * accounts (release B's and the fill build's interface file, until
 * 2026-12-10): no config and no PDA, and the two accounts it showed DLMM
 * Pro; from the position NFT's mint on, today's.
 */
const BEFORE_CONFIG_CREATE_POOL = [
  "payer",
  "dlmmSettings",
  "tokenState",
  "dlmmPool",
  "mint",
  "wsolMint",
  "launchPayer",
  "tokenVault",
  "launchTokens",
  "launchWsol",
  ...TODAY.createPool.slice(10),
];

/** The fill build's two steps (step 15, until Bench's config): today's launch, the pool's creation from before the config. */
const FILL = {
  createPool: BEFORE_CONFIG_CREATE_POOL,
  launch: TODAY.launch,
};

/** Release B's two steps: the fill build's, the launch without the close's fill book. */
const LAST = {
  createPool: BEFORE_CONFIG_CREATE_POOL,
  launch: TODAY.launch.filter((name) => name !== "fillBook"),
};

const STEPS = ["createPool", "launch"] as const;
const STEP: Record<(typeof STEPS)[number], LaunchStep> = {
  createPool: "create-pool",
  launch: "launch",
};
const isSystemProgram = (name: string) => name === "systemProgram";
const isWrappedSolMint = (name: string) => name === "wsolMint";
const placeIn = (names: string[], at: number, step: (typeof STEPS)[number]) =>
  launchStepAccount(names, at, STEP[step], isSystemProgram, isWrappedSolMint);
/** What a step from before Bench's config names at today's place: nothing for the config and its PDA. */
const beforeConfig = (name: string) =>
  name === "dlmmConfig" || name === "poolCreator" ? null : name;

describe("the four builds' launch steps", () => {
  test("today's pool's creation names 28 accounts: Bench's config at 2, its PDA at 8, the wrapped-SOL mint at 6; its launch 29: the close's fill book at 26, right after the System Program; no global settings", () => {
    expect(TODAY.createPool).toHaveLength(LAUNCH_STEP_ACCOUNTS);
    expect(TODAY.launch).toHaveLength(LAUNCH_ACCOUNTS);
    expect(TODAY.launch[LAUNCH_FILL_BOOK_AT]).toBe("fillBook");
    expect(TODAY.launch[LAUNCH_FILL_BOOK_AT - 1]).toBe("systemProgram");
    expect(TODAY.createPool).not.toContain("fillBook");
    expect(
      [2, 8, CREATE_POOL_WSOL_MINT_AT, 5].map((at) => TODAY.createPool[at])
    ).toEqual(["dlmmConfig", "poolCreator", "wsolMint", "mint"]);
    expect(TODAY.createPool).not.toContain("launchTokens");
    expect(TODAY.createPool).not.toContain("launchWsol");
    for (const step of STEPS) expect(TODAY[step]).not.toContain("global");
  });

  test("before Bench's config the pool's creation named 28 too, the wrapped-SOL mint one place nearer, where today's names the token's mint", () => {
    expect(BEFORE_CONFIG_CREATE_POOL).toHaveLength(LAUNCH_STEP_ACCOUNTS);
    expect(BEFORE_CONFIG_CREATE_POOL[CREATE_POOL_WSOL_MINT_AT - 1]).toBe(
      "wsolMint"
    );
    expect(BEFORE_CONFIG_CREATE_POOL[CREATE_POOL_WSOL_MINT_AT]).not.toBe(
      "wsolMint"
    );
    // Every account it named but the two it showed DLMM Pro is one of today's.
    expect(
      BEFORE_CONFIG_CREATE_POOL.filter(
        (name) => !TODAY.createPool.includes(name)
      )
    ).toEqual(["launchTokens", "launchWsol"]);
  });

  test("release B's named 28 each, and the oldest build's 29: the payer, the global settings at 1, then release B's in its order, the System Program at 26", () => {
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
        const fill = step === "createPool" ? beforeConfig(expected) : expected;
        const before =
          step === "createPool"
            ? fill
            : expected === "fillBook"
              ? null
              : expected;
        expect([step, at, placeIn(TODAY[step], at, step)]).toEqual([
          step,
          at,
          expected,
        ]);
        expect([step, at, placeIn(FILL[step], at, step)]).toEqual([
          step,
          at,
          fill,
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
      expect(placeIn(names, 5, "createPool")).toBe("mint");
  });

  test("addresses: the System Program at 26 marks the oldest build, which a fill book there never is; the wrapped-SOL mint at 6 today's pool's creation, which the token's mint there never is", () => {
    const named = (names: string[]) =>
      names.map((name) =>
        name === "systemProgram"
          ? "11111111111111111111111111111111"
          : name === "wsolMint"
            ? WSOL_MINT_ADDRESS
            : name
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
    for (const names of [OLDEST.createPool, LAST.createPool, TODAY.createPool])
      expect(launchStepAccount(named(names), 5, "create-pool")).toBe("mint");
    expect(launchStepAccount(named(TODAY.createPool), 2, "create-pool")).toBe(
      "dlmmConfig"
    );
    expect(
      launchStepAccount(named(LAST.createPool), 2, "create-pool")
    ).toBeNull();
    expect(launchStepAccount(named(LAST.createPool), 9, "create-pool")).toBe(
      "tokenVault"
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
