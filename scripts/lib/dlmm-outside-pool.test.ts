/**
 * An outsider's attempt to create a Bench token's pool on DLMM Pro
 * (dlmm-outside-pool.ts), against what it is copied from: DLMM Pro's
 * interface file (anchor/idls/dlmm_pro.json) for the instruction's
 * accounts, and the instruction Meteora's SDK built for Bench's own pool
 * parameters (anchor/programs/bench/tests/fixtures/dlmm_math.vectors.json,
 * written by spike/scripts/22-dlmm-vectors.ts) for its data and, account by
 * account, for the whole instruction. The checks are held to how a node
 * words each way an attempt can end. tests/dlmm-e2e holds the same
 * functions to mainnet's DLMM Pro build. No network:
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
import { findTokenVaultPda } from "../../app/generated/bench";
import {
  DLMM_PRO_PROGRAM_ADDRESS,
  dlmmProErrorName,
  INITIALIZE_LAUNCH_POOL_DISCRIMINATOR,
} from "../../app/lib/dlmm/program";
import {
  TOKEN_PROGRAM_ADDRESS,
  WSOL_MINT_ADDRESS,
} from "../../app/lib/launch-addresses";
import { TOTAL_SUPPLY } from "../../app/lib/launch-template";
import { findTraderAccounts } from "../../app/lib/trade/instructions";
import { failedNames } from "./dlmm-devnet";
import type { AccountData } from "./dlmm-devnet-launch";
import {
  ANCHOR_CONSTRAINT_TOKEN_MINT,
  ANCHOR_CONSTRAINT_TOKEN_OWNER,
  DLMM_INVALID_TOKEN_OWNER_PROOF,
  findOutsidePoolAddresses,
  getOutsidePoolAttempt,
  getOutsidePoolInstruction,
  INITIALIZE_LAUNCH_POOL_ACCOUNTS,
  OUTSIDE_POOL_CASES,
  OUTSIDE_POOL_DATA,
  OUTSIDER_WRAPPED_LAMPORTS,
  outsidePoolCreatorChecks,
  outsidePoolFreeChecks,
  outsidePoolInUseChecks,
  outsidePoolRefusalChecks,
  outsidePoolVaultChecks,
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
  ({ name }) => name === "initialize_launch_pool"
)!;
/** The pool the SDK built its instruction for: Bench's planned template. */
const PLANNED = vectors.pools.find((pool) => pool.tickSpacing === 32)!;
const SYSTEM_PROGRAM = address("11111111111111111111111111111111");
const ATA_PROGRAM = address("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
/** An address that is nobody's here. */
const OTHER = address("11111111111111111111111111111112");

const MINT = address(PLANNED.mint);
const OUTSIDER = createNoopSigner(address(PLANNED.payer));

describe("DLMM Pro's initialize_launch_pool, as written out for the scripts", () => {
  test("its accounts, their roles and the three that may be left out are the interface file's", () => {
    expect(INITIALIZE_LAUNCH_POOL_ACCOUNTS).toEqual(
      INITIALIZE.accounts.map(({ name, writable, signer, optional }) => ({
        name,
        writable: writable === true,
        signer: signer === true,
        optional: optional === true,
      }))
    );
    expect(INITIALIZE_LAUNCH_POOL_ACCOUNTS).toHaveLength(19);
    expect(
      INITIALIZE_LAUNCH_POOL_ACCOUNTS.filter(({ optional }) => optional).map(
        ({ name }) => name
      )
    ).toEqual([
      "tick_array_bitmap_extension",
      "token_badge_x",
      "token_badge_y",
    ]);
    // Only the payer signs.
    expect(
      INITIALIZE_LAUNCH_POOL_ACCOUNTS.filter(({ signer }) => signer).map(
        ({ name }) => name
      )
    ).toEqual(["payer"]);
  });

  test("its data is what Meteora's SDK wrote for Bench's pool at tick spacing 32, behind the instruction's discriminator", () => {
    expect(getBase16Decoder().decode(OUTSIDE_POOL_DATA)).toBe(
      PLANNED.instructionData
    );
    expect([...OUTSIDE_POOL_DATA.slice(0, 8)]).toEqual(
      INITIALIZE.discriminator
    );
    expect([...OUTSIDE_POOL_DATA.slice(0, 8)]).toEqual([
      ...INITIALIZE_LAUNCH_POOL_DISCRIMINATOR,
    ]);
    // The only address that may add liquidity there, and then the only one that may remove it: the SDK's stand-in, no token state of Bench's.
    expect(
      [OUTSIDE_POOL_DATA.slice(96, 128), OUTSIDE_POOL_DATA.slice(128, 160)].map(
        (key) => getAddressDecoder().decode(key)
      )
    ).toEqual([address(PLANNED.closedTo), address(PLANNED.closedTo)]);
  });

  test("the errors an attempt must meet are the interface file's and the app's", () => {
    expect(
      INTERFACE.errors.find(({ name }) => name === "InvalidTokenOwnerProof")
        ?.code
    ).toBe(DLMM_INVALID_TOKEN_OWNER_PROOF);
    expect(dlmmProErrorName(DLMM_INVALID_TOKEN_OWNER_PROOF)).toBe(
      "InvalidTokenOwnerProof"
    );
    expect(
      OUTSIDE_POOL_CASES.map(({ proof, error }) => [proof, error])
    ).toEqual([
      ["own-account", 6007],
      ["vault", ANCHOR_CONSTRAINT_TOKEN_OWNER],
      ["wrapped-sol", ANCHOR_CONSTRAINT_TOKEN_MINT],
    ]);
    expect([
      ANCHOR_CONSTRAINT_TOKEN_MINT,
      ANCHOR_CONSTRAINT_TOKEN_OWNER,
    ]).toEqual([2014, 2015]);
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

  test("for the SDK's mint, payer and proofs it is the SDK's own instruction, account by account and byte by byte", async () => {
    const instruction = await getOutsidePoolInstruction({
      mint: MINT,
      payer: OUTSIDER,
      proofX: address(PLANNED.userTokenX),
      proofY: address(PLANNED.userTokenY),
      creator: address(PLANNED.closedTo),
    });
    expect(instruction.programAddress).toBe(DLMM_PRO_PROGRAM_ADDRESS);
    expect(instruction.programAddress).toBe(address(vectors.program));
    expect(recorded(instruction)).toEqual(
      PLANNED.instructionAccounts.map(({ address: at, writable, signer }) => ({
        address: address(at),
        writable,
        signer,
      }))
    );
    expect(getBase16Decoder().decode(instruction.data!)).toBe(
      PLANNED.instructionData
    );
  });

  test("the pool is the pair's launch pool, and its creator the payer unless another is named", async () => {
    const instruction = await getOutsidePoolInstruction({
      mint: MINT,
      payer: OUTSIDER,
      proofX: OTHER,
      proofY: OTHER,
    });
    const at = (name: string) =>
      instruction.accounts![
        INITIALIZE_LAUNCH_POOL_ACCOUNTS.findIndex((meta) => meta.name === name)
      ];
    expect(at("pool").address).toBe(address(PLANNED.launchPool));
    expect(at("creator")).toEqual({
      address: OUTSIDER.address,
      role: AccountRole.READONLY,
    });
    expect(at("payer")).toMatchObject({
      address: OUTSIDER.address,
      role: AccountRole.WRITABLE_SIGNER,
    });
    expect([at("user_token_x").address, at("user_token_y").address]).toEqual([
      OTHER,
      OTHER,
    ]);
    // The three left out: the program's own address, read only.
    for (const name of [
      "tick_array_bitmap_extension",
      "token_badge_x",
      "token_badge_y",
    ])
      expect(at(name)).toEqual({
        address: DLMM_PRO_PROGRAM_ADDRESS,
        role: AccountRole.READONLY,
      });
  });
});

describe("an outsider's whole attempt as one transaction", () => {
  test("the addresses it turns on: the pair's launch pool, the outsider's own two token accounts, Bench's vault", async () => {
    const found = await findOutsidePoolAddresses({
      mint: MINT,
      outsider: OUTSIDER.address,
    });
    expect(found).toEqual({
      pool: address(PLANNED.launchPool),
      ...(await findTraderAccounts(OUTSIDER.address, MINT)),
      vault: (await findTokenVaultPda({ mint: MINT }))[0],
    });
    // Another program of Bench's has another vault.
    expect(
      (
        await findOutsidePoolAddresses(
          { mint: MINT, outsider: OUTSIDER.address },
          OTHER
        )
      ).vault
    ).not.toBe(found.vault);
  });

  test("their two token accounts if missing, a few lamports wrapped, then the attempt, which shows what the case names", async () => {
    const { tokens, wsol, vault } = await findOutsidePoolAddresses({
      mint: MINT,
      outsider: OUTSIDER.address,
    });
    const shown: Record<string, Address> = {
      "own-account": tokens,
      vault,
      "wrapped-sol": wsol,
    };
    const proofAt = INITIALIZE_LAUNCH_POOL_ACCOUNTS.findIndex(
      ({ name }) => name === "user_token_x"
    );
    for (const { proof } of OUTSIDE_POOL_CASES) {
      const { instructions, attemptAt } = await getOutsidePoolAttempt({
        mint: MINT,
        outsider: OUTSIDER,
        proof,
      });
      expect(instructions.map(({ programAddress }) => programAddress)).toEqual([
        ATA_PROGRAM,
        ATA_PROGRAM,
        SYSTEM_PROGRAM,
        TOKEN_PROGRAM_ADDRESS,
        DLMM_PRO_PROGRAM_ADDRESS,
      ]);
      expect(attemptAt).toBe(4);
      const attempt = instructions[attemptAt];
      expect(attempt.accounts![proofAt].address).toBe(shown[proof]);
      expect(attempt.accounts![proofAt + 1].address).toBe(wsol);
      // The two accounts created are the outsider's own, for the token and for wrapped SOL.
      expect(
        instructions.slice(0, 2).map(({ accounts }) => accounts![1].address)
      ).toEqual([tokens, wsol]);
      expect(
        instructions.slice(0, 2).map(({ accounts }) => accounts![3].address)
      ).toEqual([MINT, WSOL_MINT_ADDRESS]);
      // The transfer into the wrapped-SOL account: instruction 2 of the System Program, then the lamports.
      const transfer = instructions[2];
      expect(transfer.accounts!.map(({ address: at }) => at)).toEqual([
        OUTSIDER.address,
        wsol,
      ]);
      const data = transfer.data!;
      expect(
        new DataView(
          data.buffer,
          data.byteOffset,
          data.byteLength
        ).getBigUint64(4, true)
      ).toBe(OUTSIDER_WRAPPED_LAMPORTS);
      // And the wrapped-SOL account is told to count them.
      expect(instructions[3].accounts![0].address).toBe(wsol);
    }
  });
});

describe("how DLMM Pro answered", () => {
  const AT = 4;
  const POOL = address(PLANNED.launchPool);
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
    "THE ATTEMPT WOULD HAVE LANDED: a stranger could take this token's one pool address, and the token could then never launch on DLMM Pro";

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
          name: `DLMM Pro refuses an outsider who shows ${attempt.shows} (${attempt.refusal})`,
          ok: true,
          detail: `error ${attempt.error}`,
        },
      ]);
      // A client may decode the index and the code as bigints.
      expect(
        failedNames(checks(refused(BigInt(attempt.error), BigInt(AT))))
      ).toEqual([]);
      for (const err of [
        // Another case's error, the same error at another instruction, an error that is no program's, none at all.
        refused(attempt.error === 6007 ? 2015 : 6007),
        refused(attempt.error, AT - 1),
        { InstructionError: [AT, "InvalidAccountData"] },
        "BlockhashNotFound",
        null,
      ])
        expect(failedNames(checks(err))).toHaveLength(1);
    }
  });

  test("the names say what the outsider showed and how DLMM Pro must refuse it", () => {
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
      "DLMM Pro refuses an outsider who shows their own token account, which is empty (InvalidTokenOwnerProof, 6007)",
      "DLMM Pro refuses an outsider who shows Bench's vault, which holds the supply and isn't theirs (Anchor's ConstraintTokenOwner, 2015)",
      "DLMM Pro refuses an outsider who shows their wrapped SOL in the token's place (Anchor's ConstraintTokenMint, 2014)",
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

  test("any other ending is told apart: another error of DLMM Pro's, a wallet that can't pay inside the simulation, accounts that couldn't be prepared", () => {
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
    expect(detail(refused(2015))).toBe("another error: 2015");
    const poor =
      "the outsider's wallet can't pay for what the transaction creates before DLMM Pro looks at what it is shown (the System Program's error 1): take a member whose wallet holds more, none of it is spent in a simulation";
    // The pool's own accounts, inside the attempt, or the outsider's token accounts in front of it.
    expect(detail(refused(SYSTEM_INSUFFICIENT_LAMPORTS))).toBe(poor);
    expect(detail(refused(SYSTEM_INSUFFICIENT_LAMPORTS, 0))).toBe(poor);
    expect(detail(refused(17, 1))).toBe(
      'the outsider\'s own token accounts couldn\'t be prepared, at instruction 1: {"InstructionError":[1,{"Custom":17}]}'
    );
    expect(detail(refused(17n, 1n))).toBe(
      'the outsider\'s own token accounts couldn\'t be prepared, at instruction 1: {"InstructionError":[1,{"Custom":17}]}'
    );
    expect(detail({ InstructionError: [AT, "InvalidAccountData"] })).toBe(
      'another error: {"InstructionError":[4,"InvalidAccountData"]}'
    );
    expect(detail("BlockhashNotFound")).toBe(
      'another error: "BlockhashNotFound"'
    );
  });

  test("once the pool exists: already in use, at the pool's own address by the log", () => {
    const log = [
      "Program dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n invoke [1]",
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
    expect(failedNames(checks(refused(6007), log))).toEqual([taken]);
    expect(failedNames(checks(refused(0, AT - 1), log))).toEqual([taken]);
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

  test("before the attempts: Bench's vault holds the whole supply", () => {
    const failed = (vaultTokens: bigint | null) =>
      failedNames(outsidePoolVaultChecks({ vaultTokens }));
    expect(failed(TOTAL_SUPPLY)).toEqual([]);
    for (const other of [TOTAL_SUPPLY - 1n, 0n, null])
      expect(failed(other)).toEqual([
        "Bench's vault holds the whole supply: nobody else has a token to show",
      ]);
    expect(outsidePoolVaultChecks({ vaultTokens: null })[0].detail).toBe(
      "? base units"
    );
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
