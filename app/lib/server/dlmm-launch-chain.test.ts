import "./test-env";
import { describe, expect, test } from "bun:test";
import {
  AccountRole,
  address,
  getAddressEncoder,
  getProgramDerivedAddress,
  getU128Encoder,
  getU64Decoder,
  type Address,
  type Instruction,
  type ReadonlyUint8Array,
} from "@solana/kit";
import {
  AMM_DLMM_PRO,
  BENCH_PROGRAM_ADDRESS,
  DLMM_CREATE_POOL_DISCRIMINATOR,
  DLMM_LAUNCH_DISCRIMINATOR,
  findDlmmSettingsPda,
  findSaleVaultPda,
  findTokenStatePda,
  getLaunchRecordDecoder,
  getLaunchRecordEncoder,
  getTokenStateDecoder,
  getTokenStateEncoder,
  LAUNCH_GUARD_TOKENS,
  LAUNCH_SEED,
  LAUNCH_WSOL_SEED,
  SalePhase,
  TOKEN_VAULT_SEED,
} from "../../generated/bench";
import {
  decodeDlmmTickArray,
  DLMM_POSITION_ARRAY_HEADER_SIZE,
  DLMM_TICK_ARRAY_HEADER_SIZE,
  DLMM_TICK_SIZE,
} from "../dlmm/accounts";
import {
  findDlmmPoolAddress,
  findDlmmTickArrayAddress,
} from "../dlmm/addresses";
import {
  dlmmPoolAccountsOf,
  findDlmmLaunchAddresses,
  findDlmmPoolCreatorAddress,
} from "../dlmm/bench-addresses";
import { CREATE_POOL_ACCOUNTS, LAUNCH_ACCOUNTS } from "../dlmm/launch-steps";
import { findFillBookAddress } from "./fill-chain";
import {
  dlmmOpeningSqrtPrice,
  dlmmPresaleTokens,
  dlmmRangeTemplate,
  dlmmTokensLiquidity,
} from "../dlmm/launch-template";
import { positionLamports } from "../dlmm/numbers";
import { benchPoolOf } from "../dlmm/pool";
import { DLMM_PRO_PROGRAM_ADDRESS, POOL_TYPE_LAUNCH } from "../dlmm/program";
import { INTERFACE_FILE } from "../dlmm/test-interface";
import { tickArrayIndexOf } from "../dlmm/ticks";
import {
  TOKEN_2022_PROGRAM_ADDRESS,
  WSOL_MINT_ADDRESS,
} from "../launch-addresses";
import { presaleFee, TOTAL_SUPPLY } from "../launch-template";
import {
  buildDlmmCreatePoolInstruction,
  buildDlmmLaunchInstruction,
  DLMM_CREATE_POOL_COMPUTE_UNIT_LIMIT,
  DLMM_LAUNCH_COMPUTE_UNIT_LIMIT,
  DLMM_LAUNCH_COST_LAMPORTS,
  DLMM_LAUNCH_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
  DLMM_LAUNCH_MIN_PAYER_LAMPORTS,
  DLMM_LAUNCH_RENT_BUDGET_LAMPORTS,
  DLMM_SECOND_STEP_COMPUTE_UNIT_LIMIT,
  isTraceLimitAt,
  readDlmmFirstStep,
  verifyDlmmLaunch,
} from "./dlmm-launch-chain";
import { readDlmmPoolRecord, readDlmmSettings } from "./launch-chain";
import {
  BENCH_EVENT_AUTHORITY,
  bytes,
  dlmmRecordAddress,
  dlmmRecordData,
  dlmmSettingsData,
  positionNftMintBump,
  RECORDED,
  RECORDED_DLMM_CONFIG,
  RECORDED_M0,
  recordedDlmmSettings,
  recordedLaunch,
  recordedToken,
  tokenAccountData,
  type RecordedToken,
} from "./test-dlmm-launch";
import {
  createFakeChain,
  deployPrograms,
  rentFor,
  SYSTEM_PROGRAM,
  writeToken,
} from "./test-token-chain";

/**
 * A DLMM Pro launch's two instructions and its read-back
 * (dlmm-launch-chain.ts), held to what the real program did in its recorded
 * run against mainnet's DLMM Pro build
 * (anchor/programs/bench/tests/fixtures/dlmm.vectors.json): every account it
 * named in its calls into DLMM Pro, and the accounts its nine launches left.
 * No network.
 */

const SOL = 1_000_000_000n;
const NOW = 1_800_000_000n;
const URI = `https://arweave.net/${"L".repeat(43)}`;
/** The AMM a retired token's launch record names. */
const RETIRED_AMM = 0;

// ---------------------------------------------------------------- what the record says DLMM Pro was called with

type InterfaceInstruction = {
  name: string;
  discriminator: number[];
  accounts: { name: string }[];
};
const INSTRUCTIONS = INTERFACE_FILE.instructions as InterfaceInstruction[];

/**
 * The accounts of the call into DLMM Pro's `called` that Bench's
 * `instruction` made for the recorded `token`, by the names DLMM Pro's
 * interface file gives them.
 */
function recordedCall(
  token: string,
  instruction: string,
  called: string
): Record<string, Address> {
  const entry = RECORDED.calls.find(
    (calls) => calls.token === token && calls.instruction === instruction
  );
  const shape = INSTRUCTIONS.find((candidate) => candidate.name === called);
  if (!entry || !shape) throw new Error(`no recorded ${instruction}`);
  const tag = Buffer.from(shape.discriminator).toString("hex");
  const call = entry.calls.find((candidate) => candidate.data.startsWith(tag));
  if (!call) throw new Error(`${instruction} made no ${called}`);
  return Object.fromEntries(
    shape.accounts.map((account, i) => [
      account.name,
      address(call.accounts[i].address),
    ])
  );
}

/** Bench's own address of a mint, `[seed, mint]`, worked out here from the seed. */
const benchAddress = async (seed: ReadonlyUint8Array, mint: Address) =>
  (
    await getProgramDerivedAddress({
      programAddress: BENCH_PROGRAM_ADDRESS,
      seeds: [seed, getAddressEncoder().encode(mint)],
    })
  )[0];

/** An instruction's accounts with their roles. */
const rolesOf = (instruction: Instruction) =>
  (instruction.accounts ?? []).map((meta) => [meta.address, meta.role]);

const { WRITABLE, READONLY, WRITABLE_SIGNER } = AccountRole;

/** The recorded run's template: its tick arrays at spacing 32. */
const FLOOR_ARRAY = tickArrayIndexOf(
  RECORDED.template.floorTick,
  RECORDED.template.tickSpacing
);
const TOP_ARRAY = tickArrayIndexOf(
  RECORDED.template.topTick,
  RECORDED.template.tickSpacing
);

/** The token's pool accounts as its DLMM Pro record names them. */
const poolOfRecord = (token: RecordedToken) =>
  dlmmPoolAccountsOf({
    pool: address(token.pool),
    oracle: address(token.oracle),
    reserveX: address(token.reserveX),
    reserveY: address(token.reserveY),
    position: address(token.position),
    positionNftAccount: address(token.positionNftAccount),
    tickArrayLower: address(token.floorTickArray),
    tickArrayUpper: address(token.topTickArray),
  });

// ---------------------------------------------------------------- the budgets

describe("what a DLMM Pro launch may use and costs", () => {
  test("the budgets cover what the program's tests measured, with room", () => {
    expect(DLMM_LAUNCH_COMPUTE_UNIT_LIMIT).toBe(600_000);
    expect(DLMM_CREATE_POOL_COMPUTE_UNIT_LIMIT).toBe(400_000);
    expect(DLMM_SECOND_STEP_COMPUTE_UNIT_LIMIT).toBe(300_000);
    expect(DLMM_LAUNCH_LOADED_ACCOUNTS_DATA_SIZE_LIMIT).toBe(8 * 1024 * 1024);
    // The most measured for each (2026-11-24, over 50 tokens): both steps
    // together; the pool's creation alone, with every address the launch
    // creates funded below its rent; the launch alone.
    expect(374_418).toBeLessThan(DLMM_LAUNCH_COMPUTE_UNIT_LIMIT);
    expect(281_299).toBeLessThan(DLMM_CREATE_POOL_COMPUTE_UNIT_LIMIT);
    expect(143_973).toBeLessThan(DLMM_SECOND_STEP_COMPUTE_UNIT_LIMIT);
    // And with the launch's guard (2026-12-11): the same three, the launch
    // alone on a pool a stranger traded in between the two steps. Each
    // budget leaves a quarter of itself or more.
    for (const [most, budget] of [
      [429_605, DLMM_LAUNCH_COMPUTE_UNIT_LIMIT],
      [285_926, DLMM_CREATE_POOL_COMPUTE_UNIT_LIMIT],
      [214_682, DLMM_SECOND_STEP_COMPUTE_UNIT_LIMIT],
    ])
      expect(most * 4).toBeLessThanOrEqual(budget * 3);
  });

  test("the cost, the budget lent and what bench_payer must hold", () => {
    expect(DLMM_LAUNCH_RENT_BUDGET_LAMPORTS).toBe(50_000_000n);
    expect(DLMM_LAUNCH_COST_LAMPORTS).toBe(35_000_000n);
    expect(DLMM_LAUNCH_MIN_PAYER_LAMPORTS).toBe(85_000_000n);
    expect(DLMM_LAUNCH_MIN_PAYER_LAMPORTS).toBe(
      DLMM_LAUNCH_RENT_BUDGET_LAMPORTS + DLMM_LAUNCH_COST_LAMPORTS
    );
    // An account's rent where the program's tests ran, and on mainnet:
    // 6,960 lamports for each byte, and for 128 bytes more than its data.
    const rent = (bytes: bigint) => (128n + bytes) * 6_960n;
    // What the fee payer pays for and keeps: the token's DLMM Pro record
    // (413 bytes), DLMM Pro's nine accounts, the launch record (191 bytes)
    // and the payout vault (165). DLMM Pro's nine are a byte's rent less
    // for a pool whose address is a character shorter; this is the larger.
    const dlmmProRent = 25_967_760n;
    const firstStep = rent(413n) + dlmmProRent;
    const secondStep = rent(191n) + rent(165n);
    // The launch's wrapped-SOL account (165 bytes): the first step's payer
    // pays its rent, and the second step, which closes it, gives it to its
    // own payer.
    const wrapped = rent(165n);
    expect(wrapped).toBe(2_039_280n);
    // As the program's tests measured the two steps, each with its
    // 5,000-lamport fee, and both in one transaction.
    expect(firstStep + wrapped + 5_000n).toBe(31_777_400n);
    expect(secondStep - wrapped + 5_000n).toBe(2_225_240n);
    expect(firstStep + secondStep + 5_000n).toBe(33_997_640n);
    // The cost covers it sent in three transactions as well.
    expect(firstStep + secondStep + 3n * 5_000n).toBeLessThan(
      DLMM_LAUNCH_COST_LAMPORTS
    );

    // The budget pays DLMM Pro's rent.
    expect(dlmmProRent).toBeLessThan(DLMM_LAUNCH_RENT_BUDGET_LAMPORTS);

    // What the fee payer has paid out while the first step runs: the
    // budget, the record and the launch's wrapped-SOL account. With the fee
    // at its highest (0.001 SOL and the signature) on a transaction of both
    // steps that failed on landing, and again on the pool's creation alone,
    // that is the most a launch asks bench_payer to hold.
    const peak = DLMM_LAUNCH_RENT_BUDGET_LAMPORTS + rent(413n) + wrapped;
    expect(peak).toBe(55_804_640n);
    const fee = 5_000n + 1_000_000n;
    expect(peak + 2n * fee).toBe(57_814_640n);
    expect(peak + 2n * fee).toBeLessThan(DLMM_LAUNCH_MIN_PAYER_LAMPORTS);
    // And once everything is back, the payer's own account stays
    // rent-exempt after all three transactions.
    expect(firstStep + secondStep + 3n * fee + rent(0n)).toBeLessThan(
      DLMM_LAUNCH_MIN_PAYER_LAMPORTS
    );
  });
});

describe("the recorded run, as the tests set it up", () => {
  test("Bench's DLMM Pro settings: the template for 100 SOL at tick spacing 32, and Bench's config", async () => {
    const settings = await recordedDlmmSettings();
    const { template } = RECORDED;
    expect({
      floorTick: settings.floorTick,
      topTick: settings.topTick,
      tickSpacing: settings.tickSpacing,
      floorSqrtPrice: settings.floorSqrtPrice,
      feeSqrtPriceStepBps: settings.feeSqrtPriceStepBps,
      orderLamports: settings.orderLamports,
      orderSaleTokens: settings.orderSaleTokens,
      floorArrayIndex: settings.floorArrayIndex,
      topArrayIndex: settings.topArrayIndex,
    }).toEqual({
      floorTick: template.floorTick,
      topTick: template.topTick,
      tickSpacing: template.tickSpacing,
      floorSqrtPrice: BigInt(template.floorSqrtPrice),
      feeSqrtPriceStepBps: template.feeSqrtPriceStepBps,
      orderLamports: BigInt(template.orderLamports),
      orderSaleTokens: BigInt(template.orderSaleTokens),
      floorArrayIndex: -14,
      topArrayIndex: 108,
    });
    // The account is the template, the starting market cap it was set for,
    // Bench's config, its bump and 32 reserved bytes.
    expect(Object.keys(settings).sort()).toEqual(
      [
        "startingMarketCap",
        "tickSpacing",
        "floorTick",
        "topTick",
        "floorSqrtPrice",
        "targetIncreaseBps",
        "feeSqrtPriceStepBps",
        "orderLamports",
        "orderSaleTokens",
        "floorArrayIndex",
        "topArrayIndex",
        "bump",
        "poolConfig",
        "reserved",
      ].sort()
    );
    expect(settings.poolConfig).toBe(RECORDED_DLMM_CONFIG);
    expect(dlmmSettingsData(settings)).toHaveLength(143);
    // And every recorded token's pool is the pool of its mint and wrapped
    // SOL through that config, which follows from the config and the mint.
    for (const token of RECORDED.tokens)
      expect(
        (await findDlmmPoolAddress({
          config: RECORDED_DLMM_CONFIG,
          mintA: address(token.mint),
          mintB: WSOL_MINT_ADDRESS,
        })) as string
      ).toBe(token.pool);
  });
});

// ---------------------------------------------------------------- the first step

describe("buildDlmmCreatePoolInstruction", () => {
  test("every account and its role: the ones the real program named in its calls into DLMM Pro", async () => {
    const token = recordedToken("calls");
    const mint = address(token.mint);
    const init = recordedCall(
      "calls",
      "dlmm_create_pool",
      "initialize_pool_with_dynamic_config"
    );
    const open = recordedCall("calls", "dlmm_create_pool", "open_position");
    // The step's own call that puts the guard in names the token vault and
    // the launch's wrapped-SOL account.
    const add = recordedCall(
      "calls",
      "dlmm_create_pool",
      "add_liquidity_imbalance"
    );
    const payer = address(RECORDED.calls[0].payer);
    const instruction = await buildDlmmCreatePoolInstruction({
      payer,
      owner: address(token.owner),
      mint,
      settings: await recordedDlmmSettings(),
    });
    expect(instruction.programAddress).toBe(BENCH_PROGRAM_ADDRESS);
    const [dlmmSettings] = await findDlmmSettingsPda();
    // Today's build names no global settings: the template is all in
    // Bench's DLMM Pro settings.
    expect(rolesOf(instruction)).toEqual([
      [payer, WRITABLE_SIGNER],
      [dlmmSettings, READONLY],
      // Bench's config, which the settings name.
      [init.config, READONLY],
      [init.creator, READONLY],
      [await dlmmRecordAddress(mint), WRITABLE],
      [init.token_x_mint, READONLY],
      [init.token_y_mint, READONLY],
      // The launch payer pays DLMM Pro's rent.
      [init.payer, WRITABLE],
      // The program's PDA, which signs for the config inside the step.
      [init.pool_creator_authority, READONLY],
      // The token vault, which holds the whole supply: the guard leaves it
      // here for the pool.
      [add.user_token_x, WRITABLE],
      [open.nft_mint, WRITABLE],
      [open.nft_account, WRITABLE],
      [open.position, WRITABLE],
      [init.pool, WRITABLE],
      [init.oracle, WRITABLE],
      [init.reserve_x, WRITABLE],
      [init.reserve_y, WRITABLE],
      [address(token.floorTickArray), WRITABLE],
      [address(token.topTickArray), WRITABLE],
      [init.pool_authority, READONLY],
      [init.event_authority, READONLY],
      [init.program, READONLY],
      [init.token_x_program, READONLY],
      [open.token_program, READONLY],
      [open.associated_token_program, READONLY],
      [init.system_program, READONLY],
      // The launch's wrapped-SOL account, which the step creates, empty:
      // DLMM Pro's add names one. The second step's add names the same.
      [add.user_token_y, WRITABLE],
      [BENCH_EVENT_AUTHORITY, READONLY],
      [BENCH_PROGRAM_ADDRESS, READONLY],
    ]);
    expect(instruction.accounts).toHaveLength(CREATE_POOL_ACCOUNTS);
    expect(add.user_token_y).toBe(
      recordedCall("calls", "dlmm_launch", "add_liquidity_imbalance")
        .user_token_y
    );
    // The recorded calls themselves: the token state created the pool and
    // owns the position, and both calls name the same launch payer.
    expect(init.creator).toBe(address(token.tokenState));
    expect(open.owner).toBe(init.creator);
    expect(open.payer).toBe(init.payer);
    expect(init.token_x_mint).toBe(mint);
    // The pool is the pair's pool through Bench's config, the PDA that signs
    // for the config is the program's, and the vault is Bench's own address
    // of the mint.
    expect(init.config).toBe(RECORDED_DLMM_CONFIG);
    expect(init.pool).toBe(
      await findDlmmPoolAddress({
        config: RECORDED_DLMM_CONFIG,
        mintA: mint,
        mintB: WSOL_MINT_ADDRESS,
      })
    );
    expect(init.pool_creator_authority).toBe(
      await findDlmmPoolCreatorAddress()
    );
    expect(add.user_token_x).toBe(await benchAddress(TOKEN_VAULT_SEED, mint));
    // The launch passes the trusted sale's SOL through Bench's wrapped-SOL
    // address of the mint.
    expect(add.user_token_y).toBe(await benchAddress(LAUNCH_WSOL_SEED, mint));
    // The data: the instruction's tag and the rent budget, nothing else.
    const data = Uint8Array.from(instruction.data ?? []);
    expect(data).toHaveLength(16);
    expect([...data.subarray(0, 8)]).toEqual([
      ...DLMM_CREATE_POOL_DISCRIMINATOR,
    ]);
    expect(getU64Decoder().decode(data, 8)).toBe(
      DLMM_LAUNCH_RENT_BUDGET_LAMPORTS
    );
  });

  test.each(RECORDED.tokens.map((token) => [token.name, token] as const))(
    "%s: DLMM Pro's accounts are the recorded token's",
    async (_name, token) => {
      const instruction = await buildDlmmCreatePoolInstruction({
        payer: address(RECORDED.calls[0].payer),
        owner: address(token.owner),
        mint: address(token.mint),
        settings: await recordedDlmmSettings(),
      });
      const named = (instruction.accounts ?? []).map((meta) => meta.address);
      expect(named.slice(10, 19)).toEqual(
        [
          token.positionNftMint,
          token.positionNftAccount,
          token.position,
          token.pool,
          token.oracle,
          token.reserveX,
          token.reserveY,
          token.floorTickArray,
          token.topTickArray,
        ].map((at) => address(at))
      );
      expect(named.slice(2, 4)).toEqual([
        RECORDED_DLMM_CONFIG,
        address(token.tokenState),
      ]);
    }
  );

  test("the rent budget can be set; the pool follows from the config and the mint, and only its two tick arrays from the template", async () => {
    const token = recordedToken("launch-0");
    const build = (poolConfig: Address) =>
      buildDlmmCreatePoolInstruction({
        payer: address(token.owner),
        owner: address(token.owner),
        mint: address(token.mint),
        // Another template's tick arrays.
        settings: { floorArrayIndex: -7, topArrayIndex: 54, poolConfig },
        rentBudget: 30_000_000n,
      });
    const instruction = await build(RECORDED_DLMM_CONFIG);
    expect(
      getU64Decoder().decode(Uint8Array.from(instruction.data ?? []), 8)
    ).toBe(30_000_000n);
    const named = (instruction.accounts ?? []).map((meta) => meta.address);
    // The same config: the same pool, with what belongs to it.
    expect(named.slice(10, 17)).toEqual(
      [
        token.positionNftMint,
        token.positionNftAccount,
        token.position,
        token.pool,
        token.oracle,
        token.reserveX,
        token.reserveY,
      ].map((at) => address(at))
    );
    const pool = address(token.pool);
    expect(named.slice(17, 19)).toEqual([
      await findDlmmTickArrayAddress(pool, -7),
      await findDlmmTickArrayAddress(pool, 54),
    ]);
    expect(named[17]).not.toBe(address(token.floorTickArray));

    // Another config, which the settings may name from the next launch on:
    // another pool, at the address that config gives.
    const otherConfig = address(RECORDED.tokens[1].pool);
    const other = ((await build(otherConfig)).accounts ?? []).map(
      (meta) => meta.address
    );
    expect(other[2]).toBe(otherConfig);
    expect(other[13]).toBe(
      await findDlmmPoolAddress({
        config: otherConfig,
        mintA: address(token.mint),
        mintB: WSOL_MINT_ADDRESS,
      })
    );
    expect(other[13]).not.toBe(pool);
  });
});

// ---------------------------------------------------------------- the second step

describe("buildDlmmLaunchInstruction", () => {
  test("every account and its role: the ones the real program named in its calls into DLMM Pro", async () => {
    const token = recordedToken("calls");
    const mint = address(token.mint);
    const add = recordedCall("calls", "dlmm_launch", "add_liquidity_imbalance");
    const swap = recordedCall("calls", "dlmm_launch", "swap");
    const payer = address(RECORDED.calls[1].payer);
    const closedAt = 1_800_000_000n;
    const instruction = await buildDlmmLaunchInstruction({
      payer,
      owner: address(token.owner),
      mint,
      closedAt,
      pool: await poolOfRecord(token),
    });
    const [saleVault] = await findSaleVaultPda({ mint });
    expect(rolesOf(instruction)).toEqual([
      [payer, WRITABLE_SIGNER],
      [add.signer, WRITABLE],
      [await dlmmRecordAddress(mint), READONLY],
      [await benchAddress(LAUNCH_SEED, mint), WRITABLE],
      [add.token_x_mint, READONLY],
      [add.token_y_mint, READONLY],
      // The supply goes in from the token vault...
      [add.user_token_x, WRITABLE],
      [saleVault, WRITABLE],
      // ...and the trusted sale's buy goes into the payout vault, signed by
      // the launch payer, from the launch's wrapped SOL.
      [swap.user_token_out, WRITABLE],
      [swap.user, WRITABLE],
      [add.user_token_y, WRITABLE],
      [swap.pool, WRITABLE],
      [swap.oracle, WRITABLE],
      [swap.reserve_x, WRITABLE],
      [swap.reserve_y, WRITABLE],
      [add.position, WRITABLE],
      [add.nft_account, READONLY],
      [address(token.floorTickArray), WRITABLE],
      [address(token.topTickArray), WRITABLE],
      [address(token.bitmapExtension), WRITABLE],
      [swap.pool_authority, READONLY],
      [swap.event_authority, READONLY],
      [swap.program, READONLY],
      [swap.memo_program, READONLY],
      [swap.token_x_program, READONLY],
      [SYSTEM_PROGRAM, READONLY],
      // The close's fill book: what the launch buys with, and where the
      // refunds go.
      [await findFillBookAddress(mint, closedAt), WRITABLE],
      [BENCH_EVENT_AUTHORITY, READONLY],
      [BENCH_PROGRAM_ADDRESS, READONLY],
    ]);
    expect(instruction.accounts).toHaveLength(LAUNCH_ACCOUNTS);
    expect(add.signer).toBe(address(token.tokenState));
    expect(swap.user_token_in).toBe(add.user_token_y);
    expect([...(instruction.data ?? [])]).toEqual([
      ...DLMM_LAUNCH_DISCRIMINATOR,
    ]);
  });

  test.each(RECORDED.tokens.map((token) => [token.name, token] as const))(
    "%s: built from its record, it is the launch sent together with the first step",
    async (_name, token) => {
      const input = {
        payer: address(RECORDED.calls[0].payer),
        owner: address(token.owner),
        mint: address(token.mint),
        closedAt: 1_800_000_000n,
      };
      const fromRecord = await buildDlmmLaunchInstruction({
        ...input,
        pool: await poolOfRecord(token),
      });
      const fromSettings = await buildDlmmLaunchInstruction({
        ...input,
        pool: await findDlmmLaunchAddresses({
          mint: input.mint,
          owner: input.owner,
          floorArrayIndex: FLOOR_ARRAY,
          topArrayIndex: TOP_ARRAY,
          config: RECORDED_DLMM_CONFIG,
        }),
      });
      // What a node gets: the program, the accounts with their roles, the
      // data (the payer's signer stands for the same address in each).
      expect({
        program: fromRecord.programAddress,
        accounts: rolesOf(fromRecord),
        data: [...(fromRecord.data ?? [])],
      }).toEqual({
        program: fromSettings.programAddress,
        accounts: rolesOf(fromSettings),
        data: [...(fromSettings.data ?? [])],
      });
    }
  );

  test("the pool's bitmap extension, which a stranger created between the steps: the one DLMM Pro was handed", async () => {
    const token = recordedToken("calls-with-extension");
    const swap = recordedCall("calls-with-extension", "dlmm_launch", "swap");
    const instruction = await buildDlmmLaunchInstruction({
      payer: address(RECORDED.calls[0].payer),
      owner: address(token.owner),
      mint: address(token.mint),
      closedAt: 1_800_000_000n,
      pool: await poolOfRecord(token),
    });
    expect(instruction.accounts?.[19].address).toBe(
      address(token.bitmapExtension)
    );
    expect(swap.tick_array_bitmap_extension).toBe(
      address(token.bitmapExtension)
    );
    // Without one, the program hands DLMM Pro its own address in that place.
    expect(
      recordedCall("calls", "dlmm_launch", "swap").tick_array_bitmap_extension
    ).toBe(DLMM_PRO_PROGRAM_ADDRESS);
  });
});

// ---------------------------------------------------------------- the node's error

describe("isTraceLimitAt: too many calls at one instruction, and nothing else", () => {
  test("the node's error for too many calls at that instruction, its index a number or a bigint", () => {
    const error = (index: unknown, reason: unknown) => ({
      InstructionError: [index, reason],
    });
    expect(
      isTraceLimitAt(error(1, "MaxInstructionTraceLengthExceeded"), 1)
    ).toBe(true);
    expect(
      isTraceLimitAt(error(1n, "MaxInstructionTraceLengthExceeded"), 1)
    ).toBe(true);
    expect(
      isTraceLimitAt(error(0, "MaxInstructionTraceLengthExceeded"), 0)
    ).toBe(true);
  });

  test("any other error, or the same at another instruction, is not", () => {
    const error = (index: unknown, reason: unknown) => ({
      InstructionError: [index, reason],
    });
    for (const err of [
      error(0, "MaxInstructionTraceLengthExceeded"),
      error(2, "MaxInstructionTraceLengthExceeded"),
      error("1", "MaxInstructionTraceLengthExceeded"),
      error(1, { Custom: 6057 }),
      error(1, "ComputationalBudgetExceeded"),
      error(1, "maxInstructionTraceLengthExceeded"),
      { InstructionError: [1] },
      { InstructionError: [1, "MaxInstructionTraceLengthExceeded", 2] },
      { InstructionError: "MaxInstructionTraceLengthExceeded" },
      "MaxInstructionTraceLengthExceeded",
      "InsufficientFundsForFee",
      { Custom: 1 },
      null,
      undefined,
      {},
    ])
      expect({ err, trace: isTraceLimitAt(err, 1) }).toEqual({
        err,
        trace: false,
      });
  });
});

// ---------------------------------------------------------------- the readers

describe("what the launcher reads of the DLMM Pro settings and a token's record", () => {
  test("the DLMM Pro settings: the program's account only", async () => {
    const chain = createFakeChain();
    const [at] = await findDlmmSettingsPda();
    expect(await readDlmmSettings(chain.reader)).toBeNull();
    const stored = await recordedDlmmSettings();
    const data = dlmmSettingsData(stored);
    chain.set({
      address: at,
      owner: BENCH_PROGRAM_ADDRESS,
      lamports: rentFor(data.length),
      executable: false,
      data,
    });
    expect(await readDlmmSettings(chain.reader)).toMatchObject({
      startingMarketCap: RECORDED_M0,
      floorTick: stored.floorTick,
      floorArrayIndex: stored.floorArrayIndex,
      topArrayIndex: stored.topArrayIndex,
    });
    // Another program's account, or a byte short, isn't.
    chain.set({ ...chain.accounts.get(at)!, owner: SYSTEM_PROGRAM });
    expect(await readDlmmSettings(chain.reader)).toBeNull();
    chain.set({
      ...chain.accounts.get(at)!,
      owner: BENCH_PROGRAM_ADDRESS,
      data: data.subarray(1),
    });
    expect(await readDlmmSettings(chain.reader)).toBeNull();
  });

  test("a token's DLMM Pro record: the program's, of this mint", async () => {
    const chain = createFakeChain();
    const token = recordedToken("launch-1");
    const mint = address(token.mint);
    const at = await dlmmRecordAddress(mint);
    expect(await readDlmmPoolRecord(chain.reader, mint)).toBeNull();
    const data = await dlmmRecordData(token, await recordedDlmmSettings(), NOW);
    chain.set({
      address: at,
      owner: BENCH_PROGRAM_ADDRESS,
      lamports: rentFor(data.length),
      executable: false,
      data,
    });
    expect(await readDlmmPoolRecord(chain.reader, mint)).toMatchObject({
      mint,
      pool: address(token.pool),
      tickArrayUpper: address(token.topTickArray),
      floorTick: RECORDED.template.floorTick,
    });
    // A record naming another mint at this address isn't this token's.
    const other = recordedToken("launch-2");
    chain.set({
      ...chain.accounts.get(at)!,
      data: await dlmmRecordData(other, await recordedDlmmSettings(), NOW),
    });
    expect(await readDlmmPoolRecord(chain.reader, mint)).toBeNull();
  });

  test("what has become of a token's first step, from one request: due, ran with its record, or its pool through Bench's config taken by someone else", async () => {
    const chain = createFakeChain();
    const token = recordedToken("launch-1");
    const mint = address(token.mint);
    const recordAt = await dlmmRecordAddress(mint);
    const poolAt = address(token.pool);
    const pool = bytes(recordedLaunch("launch-1").pool);
    const put = (
      at: Address,
      owner: Address,
      data: Uint8Array,
      lamports = rentFor(data.length)
    ) => chain.set({ address: at, owner, lamports, executable: false, data });
    const read = () =>
      readDlmmFirstStep(chain.reader, mint, RECORDED_DLMM_CONFIG);

    // Nothing at either address: the first step is due.
    expect(await read()).toEqual({ status: "due" });
    // The record and the token's pool through Bench's config in one
    // request, and nothing read beside it: a first step that lands meanwhile
    // shows whole or not at all.
    expect(chain.requests).toEqual([[recordAt, poolAt]]);
    expect(chain.reads).toEqual([recordAt, poolAt]);

    // Lamports someone sent to the pool's address take nothing: DLMM Pro
    // creates its pool there all the same.
    put(poolAt, SYSTEM_PROGRAM, new Uint8Array(0), 5n * SOL);
    expect(await read()).toEqual({ status: "due" });

    // Someone else's pool: DLMM Pro's account at the address, and no record.
    put(poolAt, DLMM_PRO_PROGRAM_ADDRESS, pool);
    expect(await read()).toEqual({ status: "pool-taken" });
    // So is any account DLMM Pro can't create a pool in: another program's,
    // or the System Program's with data.
    put(poolAt, BENCH_PROGRAM_ADDRESS, new Uint8Array(0));
    expect(await read()).toEqual({ status: "pool-taken" });
    put(poolAt, SYSTEM_PROGRAM, new Uint8Array(1));
    expect(await read()).toEqual({ status: "pool-taken" });

    // With the token's record, the pool there is the one Bench's program
    // created: the first step ran.
    const record = await dlmmRecordData(
      token,
      await recordedDlmmSettings(),
      NOW
    );
    put(recordAt, BENCH_PROGRAM_ADDRESS, record);
    put(poolAt, DLMM_PRO_PROGRAM_ADDRESS, pool);
    const ran = await read();
    expect(ran).toMatchObject({
      status: "ran",
      record: { mint, pool: poolAt, floorTick: RECORDED.template.floorTick },
    });
    expect(ran).toEqual({
      status: "ran",
      record: (await readDlmmPoolRecord(chain.reader, mint))!,
    });

    // An account at the record's address that isn't this token's record is
    // none: another program's, or another mint's record.
    put(recordAt, SYSTEM_PROGRAM, record);
    expect(await read()).toEqual({ status: "pool-taken" });
    put(
      recordAt,
      BENCH_PROGRAM_ADDRESS,
      await dlmmRecordData(
        recordedToken("launch-2"),
        await recordedDlmmSettings(),
        NOW
      )
    );
    expect(await read()).toEqual({ status: "pool-taken" });

    // While the settings name no config, no first step can run, and the
    // record alone says whether one ran: the pool's address isn't read.
    const requests = chain.requests.length;
    const withoutConfig = () => readDlmmFirstStep(chain.reader, mint, null);
    expect(await withoutConfig()).toEqual({ status: "due" });
    expect(chain.requests.slice(requests)).toEqual([[recordAt]]);
    put(recordAt, BENCH_PROGRAM_ADDRESS, record);
    expect(await withoutConfig()).toMatchObject({ status: "ran" });
    chain.accounts.delete(recordAt);

    chain.accounts.delete(poolAt);
    expect(await read()).toEqual({ status: "due" });

    // An unreadable chain throws.
    chain.failReads = true;
    await expect(read()).rejects.toThrow("RPC is down");
  });
});

// ---------------------------------------------------------------- the read-back

/**
 * A chain with what one of the recorded launches left: the live token state
 * with the recorded sale, its launch record on DLMM Pro, its DLMM Pro record,
 * and the pool, its tick arrays and the position as the real DLMM Pro left
 * them, with the position's NFT held for the token state.
 */
async function launchedChain(name: string) {
  const token = recordedToken(name);
  const launch = recordedLaunch(name);
  const chain = createFakeChain();
  await deployPrograms(chain);
  const owner = address(token.owner);
  const mint = address(token.mint);
  const presale = BigInt(launch.presaleLamports);
  await writeToken(chain, { owner, mint, number: 7, uri: URI });
  const [state] = await findTokenStatePda({ owner });
  chain.set({
    ...chain.accounts.get(state)!,
    data: Uint8Array.from(
      getTokenStateEncoder().encode({
        ...getTokenStateDecoder().decode(chain.accounts.get(state)!.data),
        phase: SalePhase.Live,
        presaleTotal: presale,
        depositors: 1,
        closedAt: NOW - 60n,
      })
    ),
  });
  const put = (at: Address, programOwner: Address, data: Uint8Array) =>
    chain.set({
      address: at,
      owner: programOwner,
      lamports: rentFor(data.length),
      executable: false,
      data,
    });
  put(
    await benchAddress(LAUNCH_SEED, mint),
    BENCH_PROGRAM_ADDRESS,
    Uint8Array.from(
      getLaunchRecordEncoder().encode({
        mint,
        pool: address(token.pool),
        position: address(token.position),
        launchedAt: NOW,
        tokensBought: BigInt(launch.tokensBought),
        unpaidTickets: 1,
        bump: 255,
        payoutVaultBump: 254,
        positionNftMintBump: await positionNftMintBump(mint),
        restartPending: false,
        pulls: 0,
        lastPullAt: 0n,
        amm: AMM_DLMM_PRO,
        filledTotal: 0n,
        parkedTokens: 0n,
        reserved: new Uint8Array(34),
      })
    )
  );
  put(
    await dlmmRecordAddress(mint),
    BENCH_PROGRAM_ADDRESS,
    await dlmmRecordData(token, await recordedDlmmSettings(), NOW - 60n)
  );
  put(address(token.pool), DLMM_PRO_PROGRAM_ADDRESS, bytes(launch.pool));
  put(
    address(token.floorTickArray),
    DLMM_PRO_PROGRAM_ADDRESS,
    bytes(launch.floorTickArray)
  );
  put(
    address(token.topTickArray),
    DLMM_PRO_PROGRAM_ADDRESS,
    bytes(launch.topTickArray)
  );
  put(
    address(token.position),
    DLMM_PRO_PROGRAM_ADDRESS,
    bytes(launch.position)
  );
  put(
    address(token.positionNftAccount),
    TOKEN_2022_PROGRAM_ADDRESS,
    tokenAccountData(
      {
        mint: address(token.positionNftMint),
        owner: address(token.tokenState),
        amount: 1n,
      },
      true
    )
  );
  return { chain, token, launch, owner, mint, presale };
}

describe("verifyDlmmLaunch on what the real program's launches left", () => {
  test.each(RECORDED.launches.map((launch) => [launch.token, launch] as const))(
    "%s: every check holds",
    async (name) => {
      const { chain, owner, mint } = await launchedChain(name);
      expect(await verifyDlmmLaunch(chain.reader, { owner, mint })).toEqual({
        ok: true,
      });
      // The pool, its two tick arrays, the position and its NFT's account in
      // one request.
      expect(chain.requests).toHaveLength(1);
      expect(chain.requests[0]).toHaveLength(5);
    }
  );

  test("the SOL the position holds is worked out from the curve, to the lamport: the presale less its fee, less 11 lamports at most", async () => {
    const { chain, token, owner, mint, presale } =
      await launchedChain("launch-3");
    const template = dlmmRangeTemplate(
      RECORDED.template.floorTick,
      RECORDED.template.tickSpacing
    );
    const pool = address(token.pool);
    const data = chain.accounts.get(pool)!.data;
    // The app's own figure for the launch's pool agrees with the curve's.
    const read = benchPoolOf({
      address: pool,
      mint,
      pool: chain.accounts.get(pool)!,
      floorTickArray: chain.accounts.get(address(token.floorTickArray))!,
      topTickArray: chain.accounts.get(address(token.topTickArray))!,
    })!;
    const net = presale - presaleFee(presale);
    expect(net - positionLamports(read) <= 1n).toBe(true);
    // The lowest price at which the range holds net - 11 lamports.
    const least =
      template.floorSqrtPrice +
      (((net - 11n) << 64n) + template.launchLiquidity - 1n) /
        template.launchLiquidity;
    const at = (sqrtPrice: bigint) => {
      const changed = Uint8Array.from(data);
      // The pool's current price (dlmm/accounts.ts: sqrtPrice at 360).
      changed.set(getU128Encoder().encode(sqrtPrice), 360);
      chain.set({ ...chain.accounts.get(pool)!, data: changed });
      return verifyDlmmLaunch(chain.reader, { owner, mint });
    };
    expect(await at(least)).toEqual({ ok: true });
    expect(await at(least - 1n)).toEqual({
      ok: false,
      failed: ["pool-presale"],
    });
  });

  test("the launch's liquidity: the whole supply's or as much less as the launch's guard can cost, and the sale's tokens are the curve's at what the position holds", async () => {
    // A sale of 50 SOL: one large enough for the guard's liquidity to show
    // in the tokens it buys.
    const { chain, token, owner, mint, presale } =
      await launchedChain("launch-5");
    expect(presale).toBe(50_000_000_000n);
    const template = dlmmRangeTemplate(
      RECORDED.template.floorTick,
      RECORDED.template.tickSpacing
    );
    const verify = () => verifyDlmmLaunch(chain.reader, { owner, mint });
    const recordAt = await benchAddress(LAUNCH_SEED, mint);
    const at = {
      pool: address(token.pool),
      floor: address(token.floorTickArray),
      top: address(token.topTickArray),
      position: address(token.position),
    };
    const original = new Map(
      [...Object.values(at), recordAt].map((key) => [
        key,
        chain.accounts.get(key)!,
      ])
    );
    const changed = (key: Address, change: (data: Uint8Array) => void) => {
      const account = original.get(key)!;
      const data = Uint8Array.from(account.data);
      change(data);
      chain.set({ ...account, data });
    };
    const u128 = (value: bigint) => getU128Encoder().encode(value);
    // A tick's net liquidity is signed: the top's is the range's, negative.
    const i128 = (value: bigint) => u128(BigInt.asUintN(128, value));
    /** Where a tick array keeps `tick`. */
    const tickAt = (key: Address, tick: number) =>
      DLMM_TICK_ARRAY_HEADER_SIZE +
      DLMM_TICK_SIZE *
        decodeDlmmTickArray(original.get(key)!.data).ticks.findIndex(
          (candidate) => candidate.tickId === tick
        );
    /** What the sale's buy gets, and where it leaves the price, on a range of `liquidity`. */
    const curve = (liquidity: bigint) => ({
      floorSqrtPrice: template.floorSqrtPrice,
      launchLiquidity: liquidity,
    });
    /**
     * The same launch with `range` of liquidity in the pool's two ticks and
     * `position` in the program's position (dlmm/accounts.ts: the pool's
     * active liquidity at 328, its price at 360, a tick's net and gross at
     * 16 and 32, a position's first range at its header's end), the price
     * where the sale's buy leaves it, and `tokensBought` in the launch
     * record.
     */
    const launchedWith = (
      range: bigint,
      tokensBought = dlmmPresaleTokens(curve(range), presale),
      position = range
    ) => {
      changed(at.pool, (data) => {
        data.set(u128(range), 328);
        data.set(u128(dlmmOpeningSqrtPrice(curve(range), presale)), 360);
      });
      changed(at.floor, (data) => {
        const tick = tickAt(at.floor, template.floorTick);
        data.set(i128(range), tick + 16);
        data.set(u128(range), tick + 32);
      });
      changed(at.top, (data) => {
        const tick = tickAt(at.top, template.topTick);
        data.set(i128(-range), tick + 16);
        data.set(u128(range), tick + 32);
      });
      changed(at.position, (data) =>
        data.set(u128(position), DLMM_POSITION_ARRAY_HEADER_SIZE)
      );
      const record = original.get(recordAt)!;
      chain.set({
        ...record,
        data: Uint8Array.from(
          getLaunchRecordEncoder().encode({
            ...getLaunchRecordDecoder().decode(record.data),
            tokensBought,
          })
        ),
      });
      return verify();
    };
    const ok: Awaited<ReturnType<typeof verifyDlmmLaunch>> = { ok: true };
    const most = template.launchLiquidity;
    const least = dlmmTokensLiquidity(
      template,
      TOTAL_SUPPLY - LAUNCH_GUARD_TOKENS
    );
    const wholeSupplys = dlmmPresaleTokens(template, presale);

    // The launch as the real program left it: the whole supply's liquidity
    // (the guard's way in and out cost this template nothing), and writing
    // it again changes no byte.
    expect(await verify()).toEqual(ok);
    expect(await launchedWith(most)).toEqual(ok);
    for (const key of [...Object.values(at), recordAt])
      expect(chain.accounts.get(key)!.data).toEqual(original.get(key)!.data);

    // One unit less, as the guard's way in and out costs 3 of the SDK's 25
    // templates; and the least, a stranger having bought the whole guard
    // between the two steps: the sale then bought fewer tokens for its SOL.
    expect(await launchedWith(most - 1n)).toEqual(ok);
    expect(await launchedWith(least)).toEqual(ok);
    // About 109 tokens fewer for 50 SOL, beside the stranger's 1,000.
    expect(wholeSupplys - dlmmPresaleTokens(curve(least), presale)).toBe(
      108_866_903n
    );

    // Less than the supply without the guard makes, or more than the whole
    // supply makes, is no launch's.
    const notALaunchs: Awaited<ReturnType<typeof verifyDlmmLaunch>> = {
      ok: false,
      failed: ["pool-liquidity", "position-liquidity"],
    };
    expect(await launchedWith(least - 1n, wholeSupplys)).toEqual(notALaunchs);
    expect(await launchedWith(most + 1n, wholeSupplys)).toEqual(notALaunchs);

    // The tokens the record says the sale bought are held to the liquidity
    // the position holds: neither the whole supply's figure on a range that
    // holds less, nor the reverse, nor one base unit off.
    const otherTokens: Awaited<ReturnType<typeof verifyDlmmLaunch>> = {
      ok: false,
      failed: ["tokens-bought"],
    };
    expect(await launchedWith(least, wholeSupplys)).toEqual(otherTokens);
    expect(
      await launchedWith(most, dlmmPresaleTokens(curve(least), presale))
    ).toEqual(otherTokens);
    expect(await launchedWith(most, wholeSupplys - 1n)).toEqual(otherTokens);

    // And the position's liquidity is the range's own, to the unit: that is
    // the `pool` check's (dlmm/pool.ts: other-position).
    expect(
      await launchedWith(
        most,
        dlmmPresaleTokens(curve(most - 1n), presale),
        most - 1n
      )
    ).toEqual({ ok: false, failed: ["pool"] });
  });

  test("read as a DLMM Pro launch, a retired token's launch record fails launch-record alone", async () => {
    const { chain, owner, mint } = await launchedChain("launch-2");
    const at = await benchAddress(LAUNCH_SEED, mint);
    const account = chain.accounts.get(at)!;
    chain.set({
      ...account,
      data: Uint8Array.from(
        getLaunchRecordEncoder().encode({
          ...getLaunchRecordDecoder().decode(account.data),
          amm: RETIRED_AMM,
        })
      ),
    });
    expect(await verifyDlmmLaunch(chain.reader, { owner, mint })).toEqual({
      ok: false,
      failed: ["launch-record"],
    });
  });

  test("the pool's kind: through the config its record names, the program's PDA its partner without a share; a launch pool only for a record that names no config", async () => {
    const { chain, owner, mint } = await launchedChain("launch-0");
    const token = recordedToken("launch-0");
    const poolAt = address(token.pool);
    const original = chain.accounts.get(poolAt)!;
    const verify = () => verifyDlmmLaunch(chain.reader, { owner, mint });
    const withPool = (change: (data: Uint8Array) => void) => {
      const data = Uint8Array.from(original.data);
      change(data);
      chain.set({ ...original, data });
      return verify();
    };
    expect(await verify()).toEqual({ ok: true });
    // dlmm/accounts.ts: the partner at 280, its share at 568, the pool's
    // type at 570.
    const creatorFails: Awaited<ReturnType<typeof verifyDlmmLaunch>> = {
      ok: false,
      failed: ["pool-creator"],
    };
    expect(
      await withPool((data) => data.set(getAddressEncoder().encode(owner), 280))
    ).toEqual(creatorFails);
    expect(await withPool((data) => data.set(new Uint8Array(32), 280))).toEqual(
      creatorFails
    );
    expect(
      await withPool((data) => {
        data[568] = 1;
      })
    ).toEqual(creatorFails);
    expect(
      await withPool((data) => {
        data[570] = POOL_TYPE_LAUNCH;
      })
    ).toEqual(creatorFails);
    // The PDA of another program isn't Bench's.
    const [elsewhere] = await getProgramDerivedAddress({
      programAddress: DLMM_PRO_PROGRAM_ADDRESS,
      seeds: [new TextEncoder().encode("dlmm_pool_creator")],
    });
    expect(
      await withPool((data) =>
        data.set(getAddressEncoder().encode(elsewhere), 280)
      )
    ).toEqual(creatorFails);
    chain.set(original);
    expect(await verify()).toEqual({ ok: true });

    // A record that names no config stands for a launch pool from before
    // Bench's config: the pool through a config is neither at the pair's
    // launch pool's address nor a launch pool.
    const recordAt = await dlmmRecordAddress(mint);
    chain.set({
      ...chain.accounts.get(recordAt)!,
      data: await dlmmRecordData(
        token,
        await recordedDlmmSettings(),
        NOW - 60n,
        "11111111111111111111111111111111" as Address
      ),
    });
    expect(await verify()).toEqual({
      ok: false,
      failed: ["dlmm-record", "pool-creator"],
    });
  });

  test("without the token's DLMM Pro record there is nothing to compare with: everything but the token state fails", async () => {
    const { chain, owner, mint } = await launchedChain("launch-0");
    chain.accounts.delete(await dlmmRecordAddress(mint));
    expect(await verifyDlmmLaunch(chain.reader, { owner, mint })).toEqual({
      ok: false,
      failed: [
        "launch-record",
        "dlmm-record",
        "pool",
        "pool-creator",
        "pool-closed",
        "pool-fee",
        "pool-range",
        "pool-liquidity",
        "position",
        "position-liquidity",
        "position-nft",
        "tokens-bought",
        "pool-presale",
      ],
    });
  });

  test("an unreadable chain throws", async () => {
    const { chain, owner, mint } = await launchedChain("launch-0");
    chain.failReads = true;
    await expect(
      verifyDlmmLaunch(chain.reader, { owner, mint })
    ).rejects.toThrow("RPC is down");
  });
});

describe("the recorded launches' sales", () => {
  test("from the smallest deposit to 10,000 SOL, each from its own token", () => {
    const sales = RECORDED.launches.map((launch) =>
      BigInt(launch.presaleLamports)
    );
    expect(sales[0]).toBe(1_000_000n);
    expect(sales[sales.length - 1]).toBe(10_000n * SOL);
    expect(new Set(RECORDED.launches.map((launch) => launch.token)).size).toBe(
      RECORDED.launches.length
    );
  });
});
