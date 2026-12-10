/**
 * An outsider's attempt to create a Bench token's pool on DLMM Pro
 * (dlmm-outside-pool.ts), against what it is copied from: DLMM Pro's
 * interface file (anchor/idls/dlmm_pro.json) for the instruction's
 * accounts, and the instruction Meteora's SDK built for Bench's own pool
 * parameters through Bench's config
 * (anchor/programs/bench/tests/fixtures/dlmm_math.vectors.json, written by
 * spike/scripts/22-dlmm-vectors.ts) for its data and, account by account,
 * for the whole instruction. The checks are held to how a node words each
 * way an attempt can end. tests/dlmm-e2e holds the same functions to
 * mainnet's DLMM Pro build. No network:
 *   bun test --conditions=react-server scripts/lib/dlmm-outside-pool.test.ts
 */
import { describe, expect, test } from "bun:test";
import {
  AccountRole,
  address,
  createNoopSigner,
  getAddressDecoder,
  getBase16Decoder,
  getBase64Encoder,
  type Address,
} from "@solana/kit";
import dlmmInterface from "../../anchor/idls/dlmm_pro.json";
import launches from "../../anchor/programs/bench/tests/fixtures/dlmm.vectors.json";
import vectors from "../../anchor/programs/bench/tests/fixtures/dlmm_math.vectors.json";
import { findDlmmPoolCreatorAddress } from "../../app/lib/dlmm/bench-addresses";
import {
  DLMM_PRO_PROGRAM_ADDRESS,
  dlmmProErrorName,
  INITIALIZE_POOL_WITH_DYNAMIC_CONFIG_DISCRIMINATOR,
} from "../../app/lib/dlmm/program";
import { failedNames } from "./dlmm-devnet";
import type { AccountData } from "./dlmm-devnet-launch";
import {
  ANCHOR_ACCOUNT_NOT_SIGNER,
  DLMM_INVALID_POOL_CREATOR_AUTHORITY,
  findOutsidePoolAddresses,
  getOutsidePoolAttempt,
  getOutsidePoolInstruction,
  INITIALIZE_POOL_WITH_DYNAMIC_CONFIG_ACCOUNTS,
  OUTSIDE_POOL_CASES,
  OUTSIDE_POOL_DATA,
  outsidePoolCreatorChecks,
  outsidePoolFreeChecks,
  outsidePoolInUseChecks,
  outsidePoolRefusalChecks,
  sameAccountsExist,
  SYSTEM_ACCOUNT_ALREADY_IN_USE,
  SYSTEM_INSUFFICIENT_LAMPORTS,
  type AttemptOutcome,
} from "./dlmm-outside-pool";

/** The parts of DLMM Pro's interface file read here. */
const INTERFACE = dlmmInterface as unknown as {
  instructions: {
    name: string;
    discriminator: number[];
    accounts: {
      name: string;
      writable?: boolean;
      signer?: boolean;
      optional?: boolean;
    }[];
  }[];
  errors: { code: number; name: string }[];
};
const INITIALIZE = INTERFACE.instructions.find(
  ({ name }) => name === "initialize_pool_with_dynamic_config"
)!;
/** The pool the SDK built its instruction for: Bench's planned template, through Bench's config. */
const PLANNED = vectors.pools.find((pool) => pool.tickSpacing === 32)!;
const SYSTEM_PROGRAM = address("11111111111111111111111111111111");
/** An address that is nobody's here. */
const OTHER = address("11111111111111111111111111111112");

const MINT = address(PLANNED.mint);
const CONFIG = address(PLANNED.config);
const OUTSIDER = createNoopSigner(address(PLANNED.payer));
/** The program's PDA that is the config's pool creator authority. */
const POOL_CREATOR = address(PLANNED.poolCreatorAuthority);

describe("DLMM Pro's initialize_pool_with_dynamic_config, as written out for the scripts", () => {
  test("its accounts, their roles and the three that may be left out are the interface file's", () => {
    expect(INITIALIZE_POOL_WITH_DYNAMIC_CONFIG_ACCOUNTS).toEqual(
      INITIALIZE.accounts.map(({ name, writable, signer, optional }) => ({
        name,
        writable: writable === true,
        signer: signer === true,
        optional: optional === true,
      }))
    );
    expect(INITIALIZE_POOL_WITH_DYNAMIC_CONFIG_ACCOUNTS).toHaveLength(19);
    expect(
      INITIALIZE_POOL_WITH_DYNAMIC_CONFIG_ACCOUNTS.filter(
        ({ optional }) => optional
      ).map(({ name }) => name)
    ).toEqual([
      "tick_array_bitmap_extension",
      "token_badge_x",
      "token_badge_y",
    ]);
    // The payer signs, and so must the config's pool creator authority.
    expect(
      INITIALIZE_POOL_WITH_DYNAMIC_CONFIG_ACCOUNTS.filter(
        ({ signer }) => signer
      ).map(({ name }) => name)
    ).toEqual(["payer", "pool_creator_authority"]);
  });

  test("its data is what Meteora's SDK wrote for Bench's pool at tick spacing 32, behind the instruction's discriminator", () => {
    expect(getBase16Decoder().decode(OUTSIDE_POOL_DATA)).toBe(
      PLANNED.configInstructionData
    );
    expect([...OUTSIDE_POOL_DATA.slice(0, 8)]).toEqual(
      INITIALIZE.discriminator
    );
    expect([...OUTSIDE_POOL_DATA.slice(0, 8)]).toEqual([
      ...INITIALIZE_POOL_WITH_DYNAMIC_CONFIG_DISCRIMINATOR,
    ]);
    // The only address that may add liquidity there, and then the only one that may remove it: the SDK's stand-in, no token state of Bench's.
    expect(
      [OUTSIDE_POOL_DATA.slice(96, 128), OUTSIDE_POOL_DATA.slice(128, 160)].map(
        (key) => getAddressDecoder().decode(key)
      )
    ).toEqual([address(PLANNED.closedTo), address(PLANNED.closedTo)]);
  });

  test("the errors an attempt must meet are the interface file's and Anchor's", () => {
    expect(
      INTERFACE.errors.find(
        ({ name }) => name === "InvalidPoolCreatorAuthority"
      )?.code
    ).toBe(DLMM_INVALID_POOL_CREATOR_AUTHORITY);
    expect(dlmmProErrorName(DLMM_INVALID_POOL_CREATOR_AUTHORITY)).toBe(
      "InvalidPoolCreatorAuthority"
    );
    expect(
      OUTSIDE_POOL_CASES.map(({ authority, error }) => [authority, error])
    ).toEqual([
      ["own-signature", 6046],
      ["pda-unsigned", 3010],
    ]);
    expect(ANCHOR_ACCOUNT_NOT_SIGNER).toBe(3010);
  });
});

describe("the instruction a wallet would send", () => {
  /** An instruction's accounts as the SDK's record has them: address, written, signing. */
  const recorded = (
    instruction: Awaited<ReturnType<typeof getOutsidePoolInstruction>>
  ) =>
    instruction.accounts!.map(({ address: at, role }) => ({
      address: at,
      writable:
        role === AccountRole.WRITABLE || role === AccountRole.WRITABLE_SIGNER,
      signer:
        role === AccountRole.READONLY_SIGNER ||
        role === AccountRole.WRITABLE_SIGNER,
    }));
  const at = (
    instruction: Awaited<ReturnType<typeof getOutsidePoolInstruction>>,
    name: string
  ) =>
    instruction.accounts![
      INITIALIZE_POOL_WITH_DYNAMIC_CONFIG_ACCOUNTS.findIndex(
        (meta) => meta.name === name
      )
    ];

  test("for the SDK's mint, config, payer and authority it is the SDK's own instruction, account by account and byte by byte", async () => {
    const instruction = await getOutsidePoolInstruction({
      mint: MINT,
      config: CONFIG,
      payer: OUTSIDER,
      authority: createNoopSigner(POOL_CREATOR),
      creator: address(PLANNED.closedTo),
    });
    expect(instruction.programAddress).toBe(DLMM_PRO_PROGRAM_ADDRESS);
    expect(instruction.programAddress).toBe(address(vectors.program));
    expect(recorded(instruction)).toEqual(
      PLANNED.configInstructionAccounts.map(
        ({ address: account, writable, signer }) => ({
          address: address(account),
          writable,
          signer,
        })
      )
    );
    expect(getBase16Decoder().decode(instruction.data!)).toBe(
      PLANNED.configInstructionData
    );
  });

  test("the pool is the pair's pool through the config; its creator the payer unless another is named; an authority named by its address doesn't sign", async () => {
    const instruction = await getOutsidePoolInstruction({
      mint: MINT,
      config: CONFIG,
      payer: OUTSIDER,
      authority: POOL_CREATOR,
    });
    expect(at(instruction, "pool").address).toBe(address(PLANNED.configPool));
    expect(at(instruction, "config").address).toBe(CONFIG);
    expect(at(instruction, "creator")).toEqual({
      address: OUTSIDER.address,
      role: AccountRole.READONLY,
    });
    expect(at(instruction, "payer")).toMatchObject({
      address: OUTSIDER.address,
      role: AccountRole.WRITABLE_SIGNER,
    });
    expect(at(instruction, "pool_creator_authority")).toEqual({
      address: POOL_CREATOR,
      role: AccountRole.READONLY,
    });
    // The three left out: the program's own address, read only.
    for (const name of [
      "tick_array_bitmap_extension",
      "token_badge_x",
      "token_badge_y",
    ])
      expect(at(instruction, name)).toEqual({
        address: DLMM_PRO_PROGRAM_ADDRESS,
        role: AccountRole.READONLY,
      });
    // Another config: another pool.
    const elsewhere = await getOutsidePoolInstruction({
      mint: MINT,
      config: OTHER,
      payer: OUTSIDER,
      authority: POOL_CREATOR,
    });
    expect(at(elsewhere, "pool").address).not.toBe(address(PLANNED.configPool));
  });
});

describe("an outsider's whole attempt as one transaction", () => {
  test("the addresses it turns on: the token's pool through the config with its oracle and reserves, and Bench's PDA", async () => {
    const found = await findOutsidePoolAddresses({
      mint: MINT,
      config: CONFIG,
    });
    expect(found.pool).toBe(address(PLANNED.configPool));
    expect(found.poolCreator).toBe(POOL_CREATOR);
    const instruction = await getOutsidePoolInstruction({
      mint: MINT,
      config: CONFIG,
      payer: OUTSIDER,
      authority: POOL_CREATOR,
    });
    expect(
      ["oracle", "reserve_x", "reserve_y"].map(
        (name) =>
          instruction.accounts![
            INITIALIZE_POOL_WITH_DYNAMIC_CONFIG_ACCOUNTS.findIndex(
              (meta) => meta.name === name
            )
          ].address
      )
    ).toEqual([found.oracle, found.reserveX, found.reserveY]);
    // Another program of Bench's has another PDA.
    const other = await findOutsidePoolAddresses(
      { mint: MINT, config: CONFIG },
      OTHER
    );
    expect(other.poolCreator).toBe(await findDlmmPoolCreatorAddress(OTHER));
    expect(other.poolCreator).not.toBe(POOL_CREATOR);
  });

  test("the attempt alone, with the authority the case names: the outsider's signature, or Bench's PDA without one", async () => {
    const authorityAt = INITIALIZE_POOL_WITH_DYNAMIC_CONFIG_ACCOUNTS.findIndex(
      ({ name }) => name === "pool_creator_authority"
    );
    const named: Record<string, unknown> = {};
    for (const { authority } of OUTSIDE_POOL_CASES) {
      const { instructions, attemptAt } = await getOutsidePoolAttempt({
        mint: MINT,
        config: CONFIG,
        outsider: OUTSIDER,
        authority,
      });
      expect(instructions.map(({ programAddress }) => programAddress)).toEqual([
        DLMM_PRO_PROGRAM_ADDRESS,
      ]);
      expect(attemptAt).toBe(0);
      const { address: account, role } =
        instructions[attemptAt].accounts![authorityAt];
      named[authority] = { account, role };
    }
    expect(named).toEqual({
      "own-signature": {
        account: OUTSIDER.address,
        role: AccountRole.READONLY_SIGNER,
      },
      "pda-unsigned": { account: POOL_CREATOR, role: AccountRole.READONLY },
    });
  });
});

describe("how DLMM Pro answered", () => {
  const AT = 0;
  const POOL = address(PLANNED.configPool);
  const refused = (code: number | bigint, at: number | bigint = AT) => ({
    InstructionError: [at, { Custom: code }],
  });
  const outcome = (
    err: unknown,
    logs: string[] | null = []
  ): AttemptOutcome => ({
    err,
    logs,
  });
  const LANDED =
    "THE ATTEMPT WOULD HAVE LANDED: a stranger could take this token's pool address through Bench's config, and the token could then never launch on DLMM Pro";

  test("each attempt is refused with its own error at the attempt's own instruction, and with nothing else", () => {
    for (const attempt of OUTSIDE_POOL_CASES) {
      const checks = (err: unknown) =>
        outsidePoolRefusalChecks({
          attempt,
          attemptAt: AT,
          outcome: outcome(err),
        });
      expect(checks(refused(attempt.error))).toEqual([
        {
          name: `DLMM Pro refuses an outsider who ${attempt.does} (${attempt.refusal})`,
          ok: true,
          detail: `error ${attempt.error}`,
        },
      ]);
      // A client may decode the index and the code as bigints.
      expect(
        failedNames(checks(refused(BigInt(attempt.error), BigInt(AT))))
      ).toEqual([]);
      for (const err of [
        // The other case's error, the same error at another instruction, an error that is no program's, none at all.
        refused(attempt.error === 6046 ? 3010 : 6046),
        refused(attempt.error, AT + 1),
        { InstructionError: [AT, "InvalidAccountData"] },
        "BlockhashNotFound",
        null,
      ])
        expect(failedNames(checks(err))).toHaveLength(1);
    }
  });

  test("the names say whom the outsider named and how DLMM Pro must refuse it", () => {
    expect(
      OUTSIDE_POOL_CASES.map(
        (attempt) =>
          outsidePoolRefusalChecks({
            attempt,
            attemptAt: AT,
            outcome: outcome(refused(attempt.error)),
          })[0].name
      )
    ).toEqual([
      "DLMM Pro refuses an outsider who signs as the config's pool creator authority themselves (InvalidPoolCreatorAuthority, 6046)",
      "DLMM Pro refuses an outsider who names Bench's PDA as the pool creator authority without its signature (Anchor's AccountNotSigner, 3010)",
    ]);
  });

  test("an attempt that would have landed fails its check in capitals, with what that means", () => {
    for (const attempt of OUTSIDE_POOL_CASES) {
      const [check] = outsidePoolRefusalChecks({
        attempt,
        attemptAt: AT,
        outcome: outcome(null),
      });
      expect(check.ok).toBe(false);
      expect(check.detail).toBe(LANDED);
    }
  });

  test("any other ending is told apart: another error of DLMM Pro's, a wallet that can't pay for the pool's accounts inside the simulation", () => {
    const [own] = OUTSIDE_POOL_CASES;
    const detail = (err: unknown) =>
      outsidePoolRefusalChecks({
        attempt: own,
        attemptAt: AT,
        outcome: outcome(err),
      })[0].detail;
    expect(detail(refused(6040))).toBe(
      "another error: 6040 (DLMM Pro's InvalidActivationAccess)"
    );
    expect(detail(refused(3010))).toBe("another error: 3010");
    expect(detail(refused(SYSTEM_INSUFFICIENT_LAMPORTS))).toBe(
      "the outsider's wallet can't pay for the pool's accounts, which DLMM Pro creates before it looks at who signed (the System Program's error 1): take a member whose wallet holds more, none of it is spent in a simulation"
    );
    expect(detail(refused(17, 1))).toBe(
      'another error: {"InstructionError":[1,{"Custom":17}]}'
    );
    expect(detail(refused(17n, 1n))).toBe(
      'another error: {"InstructionError":[1,{"Custom":17}]}'
    );
    expect(detail({ InstructionError: [AT, "InvalidAccountData"] })).toBe(
      'another error: {"InstructionError":[0,"InvalidAccountData"]}'
    );
    expect(detail("BlockhashNotFound")).toBe(
      'another error: "BlockhashNotFound"'
    );
  });

  test("once the pool exists: already in use, at the pool's own address by the log", () => {
    const log = [
      "Program dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n invoke [1]",
      "Program log: Instruction: InitializePoolWithDynamicConfig",
      `Allocate: account Address { address: ${POOL}, base: None } already in use`,
    ];
    const checks = (err: unknown, logs: string[] | null) =>
      outsidePoolInUseChecks({
        pool: POOL,
        attemptAt: AT,
        outcome: outcome(err, logs),
      });
    const [taken, named] = checks(
      refused(SYSTEM_ACCOUNT_ALREADY_IN_USE),
      log
    ).map(({ name }) => name);
    expect([taken, named]).toEqual([
      "the pool's address is taken: an outsider's attempt to create a pool there is refused as already in use (the System Program's error 0)",
      "the address found in use is the token's pool, by the attempt's log",
    ]);
    expect(
      failedNames(checks(refused(SYSTEM_ACCOUNT_ALREADY_IN_USE), log))
    ).toEqual([]);
    // Refused for another reason, or at another instruction: the address isn't shown to be taken.
    expect(failedNames(checks(refused(6046), log))).toEqual([taken]);
    expect(failedNames(checks(refused(0, AT + 1), log))).toEqual([taken]);
    // Another address in use, a log without the line, no log at all.
    expect(
      failedNames(
        checks(refused(0), [
          `Allocate: account Address { address: ${OTHER}, base: None } already in use`,
        ])
      )
    ).toEqual([named]);
    expect(failedNames(checks(refused(0), [`${POOL} is fine`]))).toEqual([
      named,
    ]);
    expect(checks(refused(0), null)[1]).toMatchObject({
      ok: false,
      detail: "the node gave no log",
    });
    // An attempt that would have landed there says so.
    expect(checks(null, log)[0]).toMatchObject({ ok: false, detail: LANDED });
  });

  test("the pool at the address is the one the token state created: a pool Bench's program really made", () => {
    const launch = launches.launches[3];
    const token = launches.tokens.find(({ name }) => name === launch.token)!;
    const pool = {
      owner: DLMM_PRO_PROGRAM_ADDRESS,
      data: new Uint8Array(getBase64Encoder().encode(launch.pool)),
    };
    const checks = (
      found: AccountData | null,
      tokenState: Address = address(token.tokenState)
    ) => outsidePoolCreatorChecks({ pool: found, tokenState });
    expect(failedNames(checks(pool))).toEqual([]);
    expect(checks(pool, OTHER)[0]).toMatchObject({
      ok: false,
      detail: `created by ${token.tokenState}`,
    });
    // Nothing there, another program's account, and bytes that are no pool.
    for (const found of [
      null,
      { ...pool, owner: OTHER },
      { ...pool, data: pool.data.slice(0, 100) },
    ])
      expect(checks(found)[0]).toMatchObject({
        ok: false,
        detail: "no pool of DLMM Pro's lives there",
      });
  });

  test("before the first step the pool's address is free; a pool there without Bench's record is said in capitals", () => {
    const launch = launches.launches[3];
    const token = launches.tokens.find(({ name }) => name === launch.token)!;
    const pool = {
      owner: DLMM_PRO_PROGRAM_ADDRESS,
      data: new Uint8Array(getBase64Encoder().encode(launch.pool)),
    };
    const [free] = outsidePoolFreeChecks({ pool: null });
    expect(free).toEqual({
      name: "the token's pool address is free: no pool lives there before Bench's first step",
      ok: true,
      detail: "",
    });
    // Lamports someone sent to the address are no pool.
    expect(
      outsidePoolFreeChecks({
        pool: { owner: SYSTEM_PROGRAM, data: new Uint8Array(0) },
      })[0].ok
    ).toBe(true);
    expect(outsidePoolFreeChecks({ pool })[0]).toMatchObject({
      ok: false,
      detail: `THE ADDRESS IS TAKEN by a pool that ${token.tokenState} created, and Bench's program has no record of it: this token can't launch on DLMM Pro`,
    });
    expect(
      outsidePoolFreeChecks({
        pool: { ...pool, data: pool.data.slice(0, 9) },
      })[0]
    ).toMatchObject({
      ok: false,
      detail:
        "THE ADDRESS IS TAKEN by an account of DLMM Pro's, and Bench's program has no record of it: this token can't launch on DLMM Pro",
    });
  });

  test("a simulation creates and closes nothing: each account missing both times, or there both times under the same owner", () => {
    const account = (owner: Address = OTHER) => ({ owner });
    const before = [null, account()];
    expect(sameAccountsExist(before, [null, account()])).toBe(true);
    expect(sameAccountsExist([], [])).toBe(true);
    for (const after of [
      // Created, closed, under another owner, one read missing.
      [account(), account()],
      [null, null],
      [null, account(SYSTEM_PROGRAM)],
      [null],
    ])
      expect(sameAccountsExist(before, after)).toBe(false);
  });
});
