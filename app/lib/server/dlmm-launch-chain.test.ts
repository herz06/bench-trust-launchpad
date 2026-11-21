import "./test-env";
import { describe, expect, test } from "bun:test";
import {
  AccountRole,
  address,
  generateKeyPairSigner,
  getAddressEncoder,
  getProgramDerivedAddress,
  getU128Encoder,
  getU64Decoder,
  type Address,
  type Instruction,
  type ReadonlyUint8Array,
} from "@solana/kit";
import {
  AMM_DAMM_V2,
  AMM_DLMM_PRO,
  BENCH_PROGRAM_ADDRESS,
  DLMM_CREATE_POOL_DISCRIMINATOR,
  DLMM_LAUNCH_DISCRIMINATOR,
  findDlmmSettingsPda,
  findGlobalPda,
  findSaleVaultPda,
  findTokenStatePda,
  getGlobalDecoder,
  getGlobalEncoder,
  getLaunchRecordDecoder,
  getLaunchRecordEncoder,
  getTokenStateDecoder,
  getTokenStateEncoder,
  LAUNCH_SEED,
  SalePhase,
} from "../../generated/bench";
import {
  dlmmPoolAccountsOf,
  findDlmmLaunchAddresses,
} from "../dlmm/bench-addresses";
import { dlmmRangeTemplate } from "../dlmm/launch-template";
import { positionLamports } from "../dlmm/numbers";
import { benchPoolOf } from "../dlmm/pool";
import { DLMM_PRO_PROGRAM_ADDRESS } from "../dlmm/program";
import { INTERFACE_FILE } from "../dlmm/test-interface";
import { tickArrayIndexOf } from "../dlmm/ticks";
import { TOKEN_2022_PROGRAM_ADDRESS } from "../launch-addresses";
import { presaleFee } from "../launch-template";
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
  verifyDlmmLaunch,
} from "./dlmm-launch-chain";
import {
  readDlmmPoolRecord,
  readDlmmSettings,
  readLaunchConfiguration,
  readLaunchSettings,
} from "./launch-chain";
import {
  BENCH_EVENT_AUTHORITY,
  bytes,
  dlmmRecordAddress,
  dlmmRecordData,
  dlmmSettingsData,
  positionNftMintBump,
  RECORDED,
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
  type FakeChain,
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
    expect(DLMM_LAUNCH_COMPUTE_UNIT_LIMIT).toBe(500_000);
    expect(DLMM_CREATE_POOL_COMPUTE_UNIT_LIMIT).toBe(400_000);
    expect(DLMM_SECOND_STEP_COMPUTE_UNIT_LIMIT).toBe(300_000);
    expect(DLMM_LAUNCH_LOADED_ACCOUNTS_DATA_SIZE_LIMIT).toBe(8 * 1024 * 1024);
    // docs/dlmm-pro.md, section 2, item 2: the most measured for each.
    expect(350_000).toBeLessThan(DLMM_LAUNCH_COMPUTE_UNIT_LIMIT);
    expect(219_000).toBeLessThan(DLMM_CREATE_POOL_COMPUTE_UNIT_LIMIT);
    expect(130_000).toBeLessThan(DLMM_SECOND_STEP_COMPUTE_UNIT_LIMIT);
  });

  test("the cost, the budget lent and what bench_payer must hold", () => {
    expect(DLMM_LAUNCH_RENT_BUDGET_LAMPORTS).toBe(50_000_000n);
    expect(DLMM_LAUNCH_COST_LAMPORTS).toBe(35_000_000n);
    expect(DLMM_LAUNCH_MIN_PAYER_LAMPORTS).toBe(85_000_000n);
    expect(DLMM_LAUNCH_MIN_PAYER_LAMPORTS).toBe(
      DLMM_LAUNCH_RENT_BUDGET_LAMPORTS + DLMM_LAUNCH_COST_LAMPORTS
    );
    // What the program's tests measured for both steps in one transaction
    // (fee included), and the rent DLMM Pro's accounts took of the budget.
    expect(33_997_640n).toBeLessThan(DLMM_LAUNCH_COST_LAMPORTS);
    expect(25_967_760n).toBeLessThan(DLMM_LAUNCH_RENT_BUDGET_LAMPORTS);
  });
});

describe("the recorded run, as the tests set it up", () => {
  test("Bench's DLMM Pro settings: the recorded config, and the template for 100 SOL at tick spacing 32", async () => {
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
    for (const token of RECORDED.tokens)
      expect(token.config).toBe(settings.config as string);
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
    const payer = address(RECORDED.calls[0].payer);
    const instruction = await buildDlmmCreatePoolInstruction({
      payer,
      owner: address(token.owner),
      mint,
      settings: await recordedDlmmSettings(),
    });
    expect(instruction.programAddress).toBe(BENCH_PROGRAM_ADDRESS);
    const [global] = await findGlobalPda();
    const [dlmmSettings] = await findDlmmSettingsPda();
    expect(rolesOf(instruction)).toEqual([
      [payer, WRITABLE_SIGNER],
      [global, READONLY],
      [dlmmSettings, READONLY],
      [init.creator, READONLY],
      [await dlmmRecordAddress(mint), WRITABLE],
      [init.token_x_mint, READONLY],
      [init.token_y_mint, READONLY],
      // The launch payer pays DLMM Pro's rent.
      [init.payer, WRITABLE],
      [init.pool_creator_authority, READONLY],
      [init.config, READONLY],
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
      [BENCH_EVENT_AUTHORITY, READONLY],
      [BENCH_PROGRAM_ADDRESS, READONLY],
    ]);
    // The recorded calls themselves: the token state created the pool and
    // owns the position, and both calls name the same launch payer.
    expect(init.creator).toBe(address(token.tokenState));
    expect(open.owner).toBe(init.creator);
    expect(open.payer).toBe(init.payer);
    expect(init.token_x_mint).toBe(mint);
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
      expect(named.slice(9, 19)).toEqual(
        [
          token.config,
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
      expect(named[3]).toBe(address(token.tokenState));
    }
  );

  test("the rent budget can be set, and the config is the settings'", async () => {
    const token = recordedToken("launch-0");
    const other = (await generateKeyPairSigner()).address;
    const instruction = await buildDlmmCreatePoolInstruction({
      payer: address(token.owner),
      owner: address(token.owner),
      mint: address(token.mint),
      settings: await recordedDlmmSettings({ config: other }),
      rentBudget: 30_000_000n,
    });
    expect(
      getU64Decoder().decode(Uint8Array.from(instruction.data ?? []), 8)
    ).toBe(30_000_000n);
    expect(instruction.accounts?.[9].address).toBe(other);
    // Another config is another pool.
    expect(instruction.accounts?.[13].address).not.toBe(address(token.pool));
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
    const instruction = await buildDlmmLaunchInstruction({
      payer,
      owner: address(token.owner),
      mint,
      pool: await poolOfRecord(token),
    });
    const [global] = await findGlobalPda();
    const [saleVault] = await findSaleVaultPda({ mint });
    expect(rolesOf(instruction)).toEqual([
      [payer, WRITABLE_SIGNER],
      [global, READONLY],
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
      [BENCH_EVENT_AUTHORITY, READONLY],
      [BENCH_PROGRAM_ADDRESS, READONLY],
    ]);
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
          config: address(token.config),
          floorArrayIndex: FLOOR_ARRAY,
          topArrayIndex: TOP_ARRAY,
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
      pool: await poolOfRecord(token),
    });
    expect(instruction.accounts?.[20].address).toBe(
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
      error(1, { Custom: 6059 }),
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

/** Rewrites the global settings' switch. */
async function setLaunchAmm(chain: FakeChain, launchAmm: number) {
  const [global] = await findGlobalPda();
  const account = chain.accounts.get(global)!;
  chain.set({
    ...account,
    data: Uint8Array.from(
      getGlobalEncoder().encode({
        ...getGlobalDecoder().decode(account.data),
        launchAmm,
      })
    ),
  });
}

describe("what the launcher reads of the DLMM Pro settings and a token's record", () => {
  test("the switch with the launch settings, from one read of the global settings", async () => {
    const chain = createFakeChain();
    await deployPrograms(chain);
    const settings = await readLaunchSettings(chain.reader);
    expect(await readLaunchConfiguration(chain.reader)).toEqual({
      settings: settings!,
      launchAmm: AMM_DAMM_V2,
    });
    await setLaunchAmm(chain, AMM_DLMM_PRO);
    expect(await readLaunchConfiguration(chain.reader)).toEqual({
      settings: settings!,
      launchAmm: AMM_DLMM_PRO,
    });
    chain.accounts.delete((await findGlobalPda())[0]);
    expect(await readLaunchConfiguration(chain.reader)).toBeNull();
  });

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
      config: stored.config,
      startingMarketCap: RECORDED_M0,
      floorTick: stored.floorTick,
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
        reserved: new Uint8Array(50),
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

  test("read as a DLMM Pro launch, a launch record that names DAMM v2 fails launch-record alone", async () => {
    const { chain, owner, mint } = await launchedChain("launch-2");
    const at = await benchAddress(LAUNCH_SEED, mint);
    const account = chain.accounts.get(at)!;
    chain.set({
      ...account,
      data: Uint8Array.from(
        getLaunchRecordEncoder().encode({
          ...getLaunchRecordDecoder().decode(account.data),
          amm: AMM_DAMM_V2,
        })
      ),
    });
    expect(await verifyDlmmLaunch(chain.reader, { owner, mint })).toEqual({
      ok: false,
      failed: ["launch-record"],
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
