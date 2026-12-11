/**
 * launch-steps.ts against five builds' launch steps: today's order is the
 * generated client's (its parsers name the accounts in order); the config
 * build's is today's without the launch's wrapped-SOL account in the pool's
 * creation; the fill build's is today's launch and the pool's creation from
 * before Bench's config, written out below from its interface file; release
 * B's is the fill build's without the fill book; and the oldest build's is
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
import { WSOL_MINT_ADDRESS } from "../launch-addresses";
import {
  CREATE_POOL_ACCOUNTS,
  CREATE_POOL_LAUNCH_WSOL_AT,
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
    CREATE_POOL_ACCOUNTS
  ),
  launch: todaysNames(
    parseDlmmLaunchInstruction,
    Uint8Array.from(DLMM_LAUNCH_DISCRIMINATOR),
    LAUNCH_ACCOUNTS
  ),
};

/**
 * The config build's two steps (Bench's config, 2026-12-10, until the
 * launch's guard): today's launch; the pool's creation without the launch's
 * wrapped-SOL account, which that one build didn't name there.
 */
const CONFIG = {
  createPool: TODAY.createPool.filter((name) => name !== "launchWsol"),
  launch: TODAY.launch,
};

/**
 * The pool's creation as the builds before Bench's config named its
 * accounts (release B's and the fill build's interface file, until
 * 2026-12-10): no config and no PDA, and the two accounts it showed DLMM
 * Pro, the launch's wrapped-SOL account one of them; from the position
 * NFT's mint on, the config build's.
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
  ...CONFIG.createPool.slice(10),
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

describe("the five builds' launch steps", () => {
  test("today's pool's creation names 29 accounts: Bench's config at 2, its PDA at 8, the wrapped-SOL mint at 6, the launch's wrapped-SOL account at 26, right after the System Program; its launch 29: the close's fill book at 26, right after the System Program; no global settings", () => {
    expect(TODAY.createPool).toHaveLength(CREATE_POOL_ACCOUNTS);
    expect(TODAY.launch).toHaveLength(LAUNCH_ACCOUNTS);
    expect(TODAY.launch[LAUNCH_FILL_BOOK_AT]).toBe("fillBook");
    expect(TODAY.launch[LAUNCH_FILL_BOOK_AT - 1]).toBe("systemProgram");
    expect(TODAY.createPool).not.toContain("fillBook");
    expect(
      [2, 8, CREATE_POOL_WSOL_MINT_AT, 5].map((at) => TODAY.createPool[at])
    ).toEqual(["dlmmConfig", "poolCreator", "wsolMint", "mint"]);
    expect(TODAY.createPool[CREATE_POOL_LAUNCH_WSOL_AT]).toBe("launchWsol");
    expect(TODAY.createPool[CREATE_POOL_LAUNCH_WSOL_AT - 1]).toBe(
      "systemProgram"
    );
    expect(TODAY.createPool.slice(CREATE_POOL_LAUNCH_WSOL_AT + 1)).toEqual([
      "eventAuthority",
      "program",
    ]);
    expect(TODAY.createPool).not.toContain("launchTokens");
    for (const step of STEPS) expect(TODAY[step]).not.toContain("global");
  });

  test("the config build's pool's creation named 28: today's without the launch's wrapped-SOL account, every other account in today's order", () => {
    expect(CONFIG.createPool).toHaveLength(LAUNCH_STEP_ACCOUNTS);
    expect(CONFIG.createPool).not.toContain("launchWsol");
    expect(CONFIG.createPool.slice(0, CREATE_POOL_LAUNCH_WSOL_AT)).toEqual(
      TODAY.createPool.slice(0, CREATE_POOL_LAUNCH_WSOL_AT)
    );
    expect(CONFIG.createPool[CREATE_POOL_WSOL_MINT_AT]).toBe("wsolMint");
  });

  test("before Bench's config the pool's creation named 28 too, the wrapped-SOL mint one place nearer, where today's names the token's mint", () => {
    expect(BEFORE_CONFIG_CREATE_POOL).toHaveLength(LAUNCH_STEP_ACCOUNTS);
    expect(BEFORE_CONFIG_CREATE_POOL[CREATE_POOL_WSOL_MINT_AT - 1]).toBe(
      "wsolMint"
    );
    expect(BEFORE_CONFIG_CREATE_POOL[CREATE_POOL_WSOL_MINT_AT]).not.toBe(
      "wsolMint"
    );
    // Every account it named but one it showed DLMM Pro is one of today's:
    // the launch's wrapped-SOL account is back, at another place.
    expect(
      BEFORE_CONFIG_CREATE_POOL.filter(
        (name) => !TODAY.createPool.includes(name)
      )
    ).toEqual(["launchTokens"]);
    expect(BEFORE_CONFIG_CREATE_POOL[9]).toBe("launchWsol");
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
  test("from a step of any build, every place: the same account; the fill book only in the launches since the fill, the launch's wrapped-SOL account in every pool's creation but the config build's, and never the global settings", () => {
    for (const step of STEPS)
      for (let at = 0; at < TODAY[step].length; at++) {
        const expected = TODAY[step][at];
        const fill = step === "createPool" ? beforeConfig(expected) : expected;
        expect([step, at, placeIn(CONFIG[step], at, step)]).toEqual([
          step,
          at,
          step === "createPool" && expected === "launchWsol" ? null : expected,
        ]);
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
    for (const names of [
      TODAY.createPool,
      CONFIG.createPool,
      LAST.createPool,
      OLDEST.createPool,
    ])
      expect(placeIn(names, 5, "createPool")).toBe("mint");
  });

  test("the launch's wrapped-SOL account, today's 26: where each build's pool's creation named it, and nothing in the config build's", () => {
    const at = CREATE_POOL_LAUNCH_WSOL_AT;
    expect(placeIn(TODAY.createPool, at, "createPool")).toBe("launchWsol");
    expect(placeIn(CONFIG.createPool, at, "createPool")).toBeNull();
    expect(placeIn(LAST.createPool, at, "createPool")).toBe("launchWsol");
    expect(placeIn(OLDEST.createPool, at, "createPool")).toBe("launchWsol");
    // The two accounts after it, in every build.
    for (const names of [
      TODAY.createPool,
      CONFIG.createPool,
      LAST.createPool,
      OLDEST.createPool,
    ])
      expect(
        [at + 1, at + 2].map((place) => placeIn(names, place, "createPool"))
      ).toEqual(["eventAuthority", "program"]);
  });

  test("addresses: the System Program at 26 marks the oldest build, which a fill book or the launch's wrapped-SOL account there never is; the wrapped-SOL mint at 6 a pool's creation since Bench's config, which the token's mint there never is", () => {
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
    for (const names of [
      OLDEST.createPool,
      LAST.createPool,
      CONFIG.createPool,
      TODAY.createPool,
    ])
      expect(launchStepAccount(named(names), 5, "create-pool")).toBe("mint");
    for (const names of [CONFIG.createPool, TODAY.createPool])
      expect(launchStepAccount(named(names), 2, "create-pool")).toBe(
        "dlmmConfig"
      );
    expect(
      launchStepAccount(
        named(TODAY.createPool),
        CREATE_POOL_LAUNCH_WSOL_AT,
        "create-pool"
      )
    ).toBe("launchWsol");
    expect(
      launchStepAccount(
        named(OLDEST.createPool),
        CREATE_POOL_LAUNCH_WSOL_AT,
        "create-pool"
      )
    ).toBe("launchWsol");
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
