/**
 * The DLMM Pro launch's read-back of scripts/close-and-launch-devnet.ts
 * (dlmm-devnet-launch.ts) against launches the real programs made: the
 * pools, tick arrays and positions Bench's program left on mainnet's DLMM
 * Pro right after nine launches, from 0.001 to 10,000 SOL
 * (anchor/programs/bench/tests/fixtures/dlmm.vectors.json, written by
 * anchor/programs/bench/tests/dlmm_vectors.rs). Bench's own accounts
 * (settings, records, token state) are the ones those launches had, built
 * here from the record's addresses. Every check holds for each recorded
 * launch, and each fails on a state wrong in its own way. No network:
 *   bun test --conditions=react-server scripts/lib/dlmm-devnet-launch.test.ts
 */
import { describe, expect, test } from "bun:test";
import {
  address,
  getAddressEncoder,
  getBase64Encoder,
  type Address,
} from "@solana/kit";
import vectors from "../../anchor/programs/bench/tests/fixtures/dlmm.vectors.json";
import {
  AMM_DAMM_V2,
  AMM_DLMM_PRO,
  DLMM_CREATE_POOL_DISCRIMINATOR,
  DLMM_LAUNCH_DISCRIMINATOR,
  DLMM_POOL_DISCRIMINATOR,
  DLMM_SETTINGS_DISCRIMINATOR,
  DLMM_WITHDRAW_ALL_DISCRIMINATOR,
  BENCH_PROGRAM_ADDRESS,
  findDlmmPoolCreatorPda,
  SalePhase,
  type DlmmPool as DlmmPoolRecord,
  type DlmmSettings,
} from "../../app/generated/bench";
import { DLMM_POOL_HEADER_SIZE } from "../../app/lib/dlmm/accounts";
import { dlmmTemplateArguments } from "../../app/lib/dlmm/bench-settings";
import { DLMM_PRO_PROGRAM_ADDRESS } from "../../app/lib/dlmm/program";
import { sqrtPriceAtTick } from "../../app/lib/dlmm/ticks";
import { TOKEN_2022_PROGRAM_ADDRESS } from "../../app/lib/launch-addresses";
import { TOTAL_SUPPLY } from "../../app/lib/launch-template";
import { failedNames } from "./dlmm-devnet";
import {
  dlmmLaunchChecks,
  dlmmLaunchCostChecks,
  dlmmLaunchEventChecks,
  dlmmLaunchPathOf,
  dlmmRecordAddressesOf,
  dlmmSettingsChecks,
  type AccountData,
  type DlmmLaunchInput,
} from "./dlmm-devnet-launch";

const SOL = 1_000_000_000n;
/** The record's launches were made at a starting market cap of 100 SOL (dlmm_vectors.rs). */
const M0 = 100n * SOL;
const ARGS = dlmmTemplateArguments({
  startingMarketCap: M0,
  tickSpacing: vectors.template.tickSpacing,
});
const T = ARGS.template;
/** What the launches left in Bench's token vault: the pulls right after them found 13 base units there. */
const VAULT_DUST = 13n;

const bytes = (base64: string) =>
  new Uint8Array(getBase64Encoder().encode(base64));
const dlmm = (data: Uint8Array): AccountData => ({
  owner: DLMM_PRO_PROGRAM_ADDRESS,
  data,
});
const key = (value: string) => getAddressEncoder().encode(address(value));
/** An address that is nobody's in these launches. */
const OTHER = address("11111111111111111111111111111112");

/** A token account (SPL Token or Token-2022) holding `amount` of `mint` for `owner`. */
function tokenAccount(
  program: Address,
  mint: Address,
  owner: Address,
  amount: bigint
): AccountData {
  const data = new Uint8Array(165);
  data.set(key(mint), 0);
  data.set(key(owner), 32);
  new DataView(data.buffer).setBigUint64(64, amount, true);
  return { owner: program, data };
}

type Token = (typeof vectors.tokens)[number];
const tokenNamed = (name: string): Token => {
  const found = vectors.tokens.find((token) => token.name === name);
  if (!found) throw new Error(`no token ${name}`);
  return found;
};

/** Bench's DLMM Pro settings as the admin set them for these launches. */
function settingsOf(token: Token): DlmmSettings {
  return {
    discriminator: DLMM_SETTINGS_DISCRIMINATOR,
    config: address(token.config),
    startingMarketCap: M0,
    tickSpacing: T.tickSpacing,
    floorTick: T.floorTick,
    topTick: T.topTick,
    floorSqrtPrice: T.floorSqrtPrice,
    targetIncreaseBps: T.targetIncreaseBps,
    feeSqrtPriceStepBps: T.feeSqrtPriceStepBps,
    orderLamports: ARGS.orderLamports,
    orderSaleTokens: ARGS.orderSaleTokens,
    floorArrayIndex: T.floorTickArrayIndex,
    topArrayIndex: T.topTickArrayIndex,
    bump: 255,
    reserved: new Uint8Array(64),
  };
}

/** The token's DLMM Pro record as `dlmm_create_pool` wrote it. */
function recordOf(token: Token): DlmmPoolRecord {
  return {
    discriminator: DLMM_POOL_DISCRIMINATOR,
    mint: address(token.mint),
    pool: address(token.pool),
    oracle: address(token.oracle),
    reserveX: address(token.reserveX),
    reserveY: address(token.reserveY),
    position: address(token.position),
    positionNftAccount: address(token.positionNftAccount),
    tickArrayLower: address(token.floorTickArray),
    tickArrayUpper: address(token.topTickArray),
    floorSqrtPrice: T.floorSqrtPrice,
    floorTick: T.floorTick,
    topTick: T.topTick,
    tickSpacing: T.tickSpacing,
    orderLamports: ARGS.orderLamports,
    orderSaleTokens: ARGS.orderSaleTokens,
    createdAt: 1_795_000_000n,
    bump: 254,
    positionNftMintBump: 253,
    orderNftMintBump: 252,
    reserved: new Uint8Array(64),
  };
}

const POOL_CREATOR = (
  await findDlmmPoolCreatorPda({
    programAddress: address(vectors.benchProgram),
  })
)[0];

/** What the script reads right after the recorded launch `index`. */
async function launchInput(index: number): Promise<DlmmLaunchInput> {
  const launch = vectors.launches[index];
  const token = tokenNamed(launch.token);
  const mint = address(token.mint);
  const tokenState = address(token.tokenState);
  const positionNftMint = address(token.positionNftMint);
  const record = recordOf(token);
  const presale = BigInt(launch.presaleLamports);
  const bought = BigInt(launch.tokensBought);
  return {
    mint,
    tokenState,
    positionNftMint,
    poolCreator: POOL_CREATOR,
    presale,
    state: {
      mint,
      phase: SalePhase.Live,
      presaleTotal: presale,
      depositors: 3,
    },
    launchRecord: {
      mint,
      pool: record.pool,
      position: record.position,
      amm: AMM_DLMM_PRO,
      tokensBought: bought,
      restartPending: false,
      positionNftMintBump: record.positionNftMintBump,
      unpaidTickets: 3,
    },
    record,
    derived: await dlmmRecordAddressesOf(
      record,
      mint,
      tokenState,
      positionNftMint
    ),
    settings: settingsOf(token),
    createdNow: true,
    pool: dlmm(bytes(launch.pool)),
    floorTickArray: dlmm(bytes(launch.floorTickArray)),
    topTickArray: dlmm(bytes(launch.topTickArray)),
    position: dlmm(bytes(launch.position)),
    positionNftAccount: tokenAccount(
      TOKEN_2022_PROGRAM_ADDRESS,
      positionNftMint,
      tokenState,
      1n
    ),
    tokenVault: tokenAccount(OTHER, mint, OTHER, VAULT_DUST),
    reserveX: tokenAccount(
      OTHER,
      mint,
      OTHER,
      TOTAL_SUPPLY - VAULT_DUST - bought
    ),
    payoutVault: tokenAccount(OTHER, mint, OTHER, bought),
    helpersLeft: false,
  };
}

// ---------------------------------------------------------------- byte edits

const view = (data: Uint8Array) =>
  new DataView(data.buffer, data.byteOffset, data.byteLength);
/** A copy of `account` with `edit` applied to its data. */
const edited = (
  account: AccountData | null,
  edit: (data: Uint8Array) => void
): AccountData => {
  const data = Uint8Array.from(account!.data);
  edit(data);
  return { owner: account!.owner, data };
};
const setU128 = (data: Uint8Array, at: number, value: bigint) => {
  view(data).setBigUint64(at, value & ((1n << 64n) - 1n), true);
  view(data).setBigUint64(at + 8, value >> 64n, true);
};
const setI128 = (data: Uint8Array, at: number, value: bigint) =>
  setU128(data, at, value < 0n ? (1n << 128n) + value : value);
/** Where a pool's access rule sits (app/lib/dlmm/accounts.ts: decodeActivation). */
const ACCESS = DLMM_POOL_HEADER_SIZE;
/** The tick with `tickId` in a tick array's data: its offset. */
const tickAt = (data: Uint8Array, tickId: number) => {
  for (let at = 64; at + 160 <= data.length; at += 160)
    if (view(data).getInt32(at + 88, true) === tickId) return at;
  throw new Error(`no tick ${tickId}`);
};

/** The checks that fail on the recorded launch `index` once `change` made its input wrong. */
async function failing(
  index: number,
  change: (input: DlmmLaunchInput) => DlmmLaunchInput
) {
  return failedNames(dlmmLaunchChecks(change(await launchInput(index))));
}

const LIVE = "the token is live, the frozen amount unchanged";
const LAUNCH_RECORD =
  "the launch record names DLMM Pro, the pool and the position of the token's DLMM record, no restart owed";
const RECORD =
  "the token's DLMM record names the pool's own accounts, a usable floor and the highest usable tick as its top";
const RECORD_TEMPLATE =
  "the pool was created with the template in Bench's DLMM settings";
const TOKENS =
  "the pool pairs the token with wrapped SOL, both classic SPL tokens, in the record's reserves";
const CREATOR = "the token state created the pool, through Bench's config";
const START = "the pool started at the floor's price, the floor tick's own";
const SPACING = "the pool's tick spacing is the template's";
const FEE_MODE =
  "fees in SOL only (OnlyY), counted in seconds, no fee for volatility";
const FEE_STEP = "the fee schedule is Bench's, with the template's step";
const CLOSED =
  "the pool is closed to everyone but the token state, with the template's target, not reached";
const RANGE =
  "the range runs from the floor tick to the top tick, with the launch liquidity";
const BENCH_POOL = "the app reads it as a Bench pool, with the position";
const POSITION =
  "the position is the pool's, under Bench's NFT mint, its NFT held by the token state";
const POSITION_LIQUIDITY =
  "the position holds the launch liquidity from the floor to the top, none locked or vesting, no other range";
const BOUGHT = "the trusted sale bought exactly what the curve gives";
const OPENING = "the opening price is the trusted sale's";
const SOL_HELD =
  "the position holds the trusted sale's SOL less the pool's 1.5% fee, to the lamport's rounding";
const SUPPLY_HELD =
  "the position holds the supply less what the trusted sale bought, less one unit of liquidity's rounding";
const ACCOUNTED =
  "every token is accounted for: Bench's vault keeps dust, the pool's reserve and the payout vault hold the rest, the payout vault what the sale bought";
const HELPERS = "the launch's helper accounts are gone";

// ---------------------------------------------------------------- tests

describe("the template in Bench's DLMM settings", () => {
  test("100 SOL at tick spacing 32: floor tick -53,472, top tick 443,616, a start at 100,017,488,818 lamports, fee step 15,968", () => {
    expect([T.floorTick, T.topTick]).toEqual([-53_472, 443_616]);
    expect(T.snappedStartingMarketCap).toBe(100_017_488_818n);
    expect(T.feeSqrtPriceStepBps).toBe(15_968);
    // The record's own template is that one.
    expect({
      floorTick: T.floorTick,
      topTick: T.topTick,
      tickSpacing: T.tickSpacing,
      floorSqrtPrice: T.floorSqrtPrice.toString(),
      topSqrtPrice: T.topSqrtPrice.toString(),
      feeSqrtPriceStepBps: T.feeSqrtPriceStepBps,
      orderLamports: ARGS.orderLamports.toString(),
      orderSaleTokens: ARGS.orderSaleTokens.toString(),
    }).toEqual(vectors.template);
    const checks = dlmmSettingsChecks(settingsOf(tokenNamed("launch-0")), M0);
    expect(failedNames(checks)).toEqual([]);
    expect(checks).toHaveLength(4);
    expect(checks[1].detail).toBe(
      "floor tick -53472, top tick 443616 at tick spacing 32; a token starts at 100.017488818 SOL of market cap (M0 100 SOL)"
    );
  });

  test("each fails on its own wrong setting", () => {
    const settings = settingsOf(tokenNamed("launch-0"));
    const failed = (change: Partial<DlmmSettings>, m0 = M0) =>
      failedNames(dlmmSettingsChecks({ ...settings, ...change }, m0));
    expect(failed({}, 2n * M0)).toEqual([
      "Bench's DLMM Pro settings are ready for today's starting market cap",
    ]);
    expect(
      failed({ config: "11111111111111111111111111111111" as Address })
    ).toEqual([
      "Bench's DLMM Pro settings are ready for today's starting market cap",
    ]);
    expect(failedNames(dlmmSettingsChecks(null, M0))).toEqual([
      "Bench's DLMM Pro settings are ready for today's starting market cap",
    ]);
    expect(
      failed({
        floorTick: T.floorTick - T.tickSpacing,
        floorSqrtPrice: sqrtPriceAtTick(T.floorTick - T.tickSpacing),
      })
    ).toEqual([
      "the DLMM template in the settings is the one M0 gives: floor tick, top tick, the floor's price",
    ]);
    expect(failed({ feeSqrtPriceStepBps: T.feeSqrtPriceStepBps + 1 })).toEqual([
      "its fee step and its target follow from the floor's market cap",
    ]);
    expect(failed({ targetIncreaseBps: T.targetIncreaseBps - 1n })).toEqual([
      "its fee step and its target follow from the floor's market cap",
    ]);
    expect(failed({ orderSaleTokens: ARGS.orderSaleTokens + 1n })).toEqual([
      "its tick arrays, the pull's order and the pull's sale are the ones M0 gives",
    ]);
    expect(failed({ topArrayIndex: T.topTickArrayIndex - 1 })).toEqual([
      "its tick arrays, the pull's order and the pull's sale are the ones M0 gives",
    ]);
  });
});

describe("the addresses a token's DLMM record names", () => {
  for (const token of vectors.tokens)
    test(`${token.name}: from its pool, its range and Bench's NFT mint, as the recorded launch had them`, async () => {
      expect(
        await dlmmRecordAddressesOf(
          { pool: address(token.pool), ...T },
          address(token.mint),
          address(token.tokenState),
          address(token.positionNftMint)
        )
      ).toEqual({
        reserveX: address(token.reserveX),
        reserveY: address(token.reserveY),
        oracle: address(token.oracle),
        position: address(token.position),
        positionNftAccount: address(token.positionNftAccount),
        tickArrayLower: address(token.floorTickArray),
        tickArrayUpper: address(token.topTickArray),
      });
    });
});

describe("every recorded launch reads back", () => {
  for (const [index, launch] of vectors.launches.entries())
    test(`launches[${index}]: a trusted sale of ${launch.presaleLamports} lamports`, async () => {
      const input = await launchInput(index);
      const checks = dlmmLaunchChecks(input);
      expect(failedNames(checks)).toEqual([]);
      expect(checks).toHaveLength(21);
      // A pool created before this run: the record's own template counts.
      expect(
        failedNames(dlmmLaunchChecks({ ...input, createdNow: false }))
      ).toEqual([]);
      // Once a depositor is paid, the token accounts aren't the launch's any more.
      const paying = dlmmLaunchChecks({
        ...input,
        launchRecord: { ...input.launchRecord!, unpaidTickets: 2 },
        payoutVault: null,
      });
      expect(failedNames(paying)).toEqual([]);
      expect(paying.map(({ name }) => name)).not.toContain(ACCOUNTED);
    });
});

describe("each check fails on its own wrong state (launches[3], 1 SOL)", () => {
  test("not live, or another frozen amount", async () => {
    expect(
      await failing(3, (input) => ({
        ...input,
        state: { ...input.state!, phase: SalePhase.Closed },
      }))
    ).toEqual([LIVE]);
    expect(
      await failing(3, (input) => ({
        ...input,
        state: { ...input.state!, presaleTotal: input.presale + 1n },
      }))
    ).toEqual([LIVE]);
  });

  test("a launch record of DAMM v2, of another pool, or with a restart owed", async () => {
    for (const change of [
      { amm: AMM_DAMM_V2 },
      { pool: OTHER },
      { restartPending: true },
    ])
      expect(
        await failing(3, (input) => ({
          ...input,
          launchRecord: { ...input.launchRecord!, ...change },
        }))
      ).toEqual([LAUNCH_RECORD]);
  });

  test("a record that names another oracle, or a top that isn't the highest usable tick", async () => {
    expect(
      await failing(3, (input) => ({
        ...input,
        record: { ...input.record!, oracle: OTHER },
      }))
    ).toEqual([RECORD]);
    expect(
      await failing(3, (input) => ({
        ...input,
        record: { ...input.record!, topTick: T.topTick - T.tickSpacing },
      }))
    ).toContain(RECORD);
  });

  test("the floor off by one tick spacing, in the record: the pool doesn't start there", async () => {
    const failed = await failing(3, (input) => ({
      ...input,
      record: {
        ...input.record!,
        floorTick: T.floorTick + T.tickSpacing,
        floorSqrtPrice: sqrtPriceAtTick(T.floorTick + T.tickSpacing),
      },
    }));
    expect(failed).toContain(START);
    expect(failed).toContain(RANGE);
    expect(failed).toContain(BOUGHT);
  });

  test("a pool created now on another template than the settings'", async () => {
    expect(
      await failing(3, (input) => ({
        ...input,
        settings: { ...input.settings!, orderSaleTokens: 1n },
      }))
    ).toEqual([RECORD_TEMPLATE]);
    expect(
      await failing(3, (input) => ({
        ...input,
        settings: { ...input.settings!, feeSqrtPriceStepBps: 1 },
      }))
    ).toEqual([RECORD_TEMPLATE]);
    // A pool created earlier keeps its own.
    expect(
      await failing(3, (input) => ({
        ...input,
        createdNow: false,
        settings: { ...input.settings!, feeSqrtPriceStepBps: 1 },
      }))
    ).toEqual([]);
  });

  test("a pool of another token, or of tokens that aren't classic SPL tokens", async () => {
    expect(
      await failing(3, (input) => ({
        ...input,
        pool: edited(input.pool, (data) => data.set(key(OTHER), 40)),
      }))
    ).toContain(TOKENS);
    expect(
      await failing(3, (input) => ({
        ...input,
        pool: edited(input.pool, (data) => (data[571] = 1)),
      }))
    ).toContain(TOKENS);
  });

  test("a pool created by someone else, or without Bench's config as its partner", async () => {
    expect(
      await failing(3, (input) => ({
        ...input,
        pool: edited(input.pool, (data) => data.set(key(OTHER), 136)),
      }))
    ).toEqual([CREATOR]);
    expect(
      await failing(3, (input) => ({
        ...input,
        pool: edited(input.pool, (data) => data.set(key(OTHER), 280)),
      }))
    ).toEqual([CREATOR]);
  });

  test("a pool that started at another price", async () => {
    expect(
      await failing(3, (input) => ({
        ...input,
        pool: edited(input.pool, (data) =>
          setU128(data, 344, T.floorSqrtPrice + 1n)
        ),
      }))
    ).toContain(START);
  });

  test("another tick spacing", async () => {
    expect(
      await failing(3, (input) => ({
        ...input,
        pool: edited(input.pool, (data) => view(data).setUint16(564, 64, true)),
      }))
    ).toContain(SPACING);
  });

  test("fees in both tokens, counted in slots, or with a fee for volatility", async () => {
    for (const [at, value] of [
      [574, 0],
      [573, 0],
      [216, 1],
    ] as const)
      expect(
        await failing(3, (input) => ({
          ...input,
          pool: edited(input.pool, (data) => (data[at] = value)),
        }))
      ).toContain(FEE_MODE);
  });

  test("another fee step", async () => {
    // The step is the u32 at byte 16 of the fee's 31 bytes (fee.ts).
    expect(
      await failing(3, (input) => ({
        ...input,
        pool: edited(input.pool, (data) =>
          view(data).setUint32(169 + 16, T.feeSqrtPriceStepBps + 1, true)
        ),
      }))
    ).toContain(FEE_STEP);
  });

  test("the closed pool: someone else allowed to add, swaps for a named address only, another target, the target reached", async () => {
    for (const edit of [
      (data: Uint8Array) => data.set(key(OTHER), ACCESS + 32),
      (data: Uint8Array) => data.set(key(OTHER), ACCESS + 64),
      (data: Uint8Array) => data.set(key(OTHER), ACCESS),
      // The second slot: mode at +112, "reached" at +113, the target (u64) at +120.
      (data: Uint8Array) =>
        view(data).setBigUint64(ACCESS + 120, T.targetIncreaseBps - 1n, true),
      (data: Uint8Array) =>
        view(data).setBigUint64(ACCESS + 120, T.targetIncreaseBps + 1n, true),
      (data: Uint8Array) => (data[ACCESS + 113] = 1),
    ])
      expect(
        await failing(3, (input) => ({
          ...input,
          pool: edited(input.pool, edit),
        }))
      ).toContain(CLOSED);
    // The target alone: nothing else notices it.
    expect(
      await failing(3, (input) => ({
        ...input,
        pool: edited(input.pool, (data) =>
          view(data).setBigUint64(ACCESS + 120, T.targetIncreaseBps - 1n, true)
        ),
      }))
    ).toEqual([CLOSED]);
  });

  test("a range that doesn't end on the top with the launch liquidity", async () => {
    expect(
      await failing(3, (input) => ({
        ...input,
        topTickArray: edited(input.topTickArray, (data) =>
          setI128(data, tickAt(data, T.topTick) + 16, -T.launchLiquidity + 1n)
        ),
      }))
    ).toContain(RANGE);
  });

  test("a pool the app doesn't read as Bench's: an order waits at the floor", async () => {
    expect(
      await failing(3, (input) => ({
        ...input,
        floorTickArray: edited(input.floorTickArray, (data) =>
          view(data).setBigUint64(tickAt(data, T.floorTick) + 96, 1n, true)
        ),
      }))
    ).toEqual([BENCH_POOL]);
  });

  test("a position under another NFT mint, or its NFT held by someone else", async () => {
    expect(
      await failing(3, (input) => ({
        ...input,
        positionNftAccount: tokenAccount(
          TOKEN_2022_PROGRAM_ADDRESS,
          input.positionNftMint,
          OTHER,
          1n
        ),
      }))
    ).toEqual([POSITION]);
    expect(
      await failing(3, (input) => ({ ...input, positionNftMint: OTHER }))
    ).toEqual([POSITION]);
  });

  test("a position with some of its liquidity locked", async () => {
    // The first slot's permanently locked liquidity: bytes 160..176.
    const failed = await failing(3, (input) => ({
      ...input,
      position: edited(input.position, (data) => setU128(data, 144 + 16, 1n)),
    }));
    expect(failed).toContain(POSITION_LIQUIDITY);
  });

  test("a sale that bought one base unit more than the curve gives", async () => {
    expect(
      await failing(3, (input) => ({
        ...input,
        launchRecord: {
          ...input.launchRecord!,
          tokensBought: input.launchRecord!.tokensBought + 1n,
        },
        payoutVault: tokenAccount(
          OTHER,
          input.mint,
          OTHER,
          input.launchRecord!.tokensBought + 1n
        ),
        reserveX: tokenAccount(
          OTHER,
          input.mint,
          OTHER,
          TOTAL_SUPPLY - VAULT_DUST - input.launchRecord!.tokensBought - 1n
        ),
      }))
    ).toEqual([BOUGHT]);
  });

  test("a trade after the launch: the price is no longer the opening one, nor what the range holds", async () => {
    const launch = vectors.launches[3];
    const failed = await failing(3, (input) => ({
      ...input,
      pool: edited(input.pool, (data) =>
        setU128(data, 360, BigInt(launch.after.sqrtPrice) + 10n ** 12n)
      ),
    }));
    expect(failed).toEqual([OPENING, SOL_HELD, SUPPLY_HELD]);
  });

  test("a range that holds less SOL than the sale's net, by more than a lamport of rounding", async () => {
    const launch = vectors.launches[3];
    // About 1,600 lamports less in the range, the price still above the floor.
    const failed = await failing(3, (input) => ({
      ...input,
      pool: edited(input.pool, (data) =>
        setU128(data, 360, BigInt(launch.after.sqrtPrice) - 2n * 10n ** 10n)
      ),
    }));
    expect(failed).toContain(SOL_HELD);
    expect(failed).toContain(OPENING);
  });

  test("the supply's tokens don't add up, or Bench's vault keeps more than dust", async () => {
    expect(
      await failing(3, (input) => ({
        ...input,
        reserveX: edited(input.reserveX, (data) =>
          view(data).setBigUint64(
            64,
            view(data).getBigUint64(64, true) - 1n,
            true
          )
        ),
      }))
    ).toEqual([ACCOUNTED]);
    const bought = BigInt(vectors.launches[3].tokensBought);
    expect(
      await failing(3, (input) => ({
        ...input,
        tokenVault: tokenAccount(OTHER, input.mint, OTHER, 1_001n),
        reserveX: tokenAccount(
          OTHER,
          input.mint,
          OTHER,
          TOTAL_SUPPLY - 1_001n - bought
        ),
      }))
    ).toEqual([ACCOUNTED]);
  });

  test("the payout vault short of what the sale bought, the supply adding up all the same", async () => {
    const bought = BigInt(vectors.launches[3].tokensBought);
    expect(
      await failing(3, (input) => ({
        ...input,
        payoutVault: tokenAccount(OTHER, input.mint, OTHER, bought - 1n),
        tokenVault: tokenAccount(OTHER, input.mint, OTHER, VAULT_DUST + 1n),
      }))
    ).toEqual([ACCOUNTED]);
  });

  test("a helper account left behind", async () => {
    expect(
      await failing(3, (input) => ({ ...input, helpersLeft: true }))
    ).toEqual([HELPERS]);
  });

  test("nothing read: every check that reads an account fails", async () => {
    const failed = await failing(3, (input) => ({
      ...input,
      record: null,
      derived: null,
      pool: null,
      floorTickArray: null,
      topTickArray: null,
      position: null,
    }));
    expect(failed).not.toContain(LIVE);
    expect(failed).not.toContain(HELPERS);
    expect(failed).toContain(START);
    expect(failed).toContain(CLOSED);
  });
});

describe("which way the launch went", () => {
  const bench = (discriminator: Uint8Array) => ({
    programAddress: BENCH_PROGRAM_ADDRESS,
    data: Uint8Array.from([...discriminator, 0, 0, 0]),
  });
  const create = bench(Uint8Array.from(DLMM_CREATE_POOL_DISCRIMINATOR));
  const launch = bench(Uint8Array.from(DLMM_LAUNCH_DISCRIMINATOR));
  const pull = bench(Uint8Array.from(DLMM_WITHDRAW_ALL_DISCRIMINATOR));
  const other = { programAddress: OTHER, data: new Uint8Array(8) };

  test("one transaction, two, or the second step alone", () => {
    expect(dlmmLaunchPathOf([[create, launch]])).toBe("one-transaction");
    expect(dlmmLaunchPathOf([[other, create, launch]])).toBe("one-transaction");
    expect(dlmmLaunchPathOf([[create], [launch]])).toBe("two-transactions");
    expect(dlmmLaunchPathOf([[launch]])).toBe("second-step-alone");
  });

  test("anything else is no path", () => {
    expect(dlmmLaunchPathOf([])).toBeNull();
    expect(dlmmLaunchPathOf([[create]])).toBeNull();
    expect(dlmmLaunchPathOf([[launch], [create]])).toBeNull();
    expect(dlmmLaunchPathOf([[create, launch], [launch]])).toBeNull();
    expect(dlmmLaunchPathOf([[pull]])).toBeNull();
    expect(dlmmLaunchPathOf([[create, launch]], OTHER)).toBeNull();
  });
});

describe("what the launch cost Bench's payer", () => {
  /** The rent of an empty account and of a token account, as LiteSVM charged them for docs/dlmm-pro.md's 0.0340 SOL. */
  const LEAST = 890_880n;
  const TOKEN_RENT = 2_039_280n;
  const kept = [3_000_000n, 2_500_000n, 7_000_000n, TOKEN_RENT, 1_461_600n];
  const base = {
    fees: 5_000n + 20_000n,
    kept: kept.map((after) => ({ before: 0n, after })),
    helpers: [
      { before: 0n, after: 0n },
      { before: 0n, after: 0n },
    ],
    // The pool's SOL reserve: its rent, and the trusted sale's wrapped SOL.
    reserveY: { before: 0n, after: TOKEN_RENT + SOL, wrappedAfter: SOL },
  };
  const rents = kept.reduce((sum, rent) => sum + rent, 0n) + TOKEN_RENT;
  const at = (spent: bigint) => ({
    before: 10n * SOL,
    after: 10n * SOL - spent,
  });

  test("the rent of what it created and the fees, to the lamport", () => {
    const { checks, spent, expected } = dlmmLaunchCostChecks({
      ...base,
      payer: at(rents + base.fees),
    });
    expect(failedNames(checks)).toEqual([]);
    expect(spent).toBe(expected);
    // A lamport more or less is a failure.
    for (const off of [1n, -1n])
      expect(
        failedNames(
          dlmmLaunchCostChecks({ ...base, payer: at(rents + base.fees + off) })
            .checks
        )
      ).toHaveLength(1);
  });

  test("lamports sent beforehand: what lay at an address it created, and at the reserve up to its rent, spare the payer; what lay at a helper comes back to it", () => {
    const gifts = {
      ...base,
      kept: [{ before: LEAST, after: kept[0] }, ...base.kept.slice(1)],
      helpers: [
        { before: LEAST, after: 0n },
        { before: 0n, after: 0n },
      ],
      reserveY: {
        before: TOKEN_RENT + 7n,
        after: TOKEN_RENT + 7n + SOL,
        wrappedAfter: SOL + 7n,
      },
    };
    const spent = rents + base.fees - LEAST - LEAST - TOKEN_RENT;
    expect(
      failedNames(dlmmLaunchCostChecks({ ...gifts, payer: at(spent) }).checks)
    ).toEqual([]);
    // The planted defect "the gift not counted": the payer as if nothing lay there.
    expect(
      failedNames(
        dlmmLaunchCostChecks({ ...gifts, payer: at(rents + base.fees) }).checks
      )
    ).toHaveLength(1);
  });

  test("the second step alone: the pool's accounts were there, only the launch's own are new", () => {
    const second = {
      fees: 5_000n,
      kept: [
        { before: 3_000_000n, after: 3_000_000n },
        { before: 0n, after: 2_500_000n },
        { before: 0n, after: TOKEN_RENT },
      ],
      helpers: [
        { before: 0n, after: 0n },
        { before: 0n, after: 0n },
      ],
      reserveY: {
        before: TOKEN_RENT,
        after: TOKEN_RENT + SOL,
        wrappedAfter: SOL,
      },
    };
    expect(
      failedNames(
        dlmmLaunchCostChecks({
          ...second,
          payer: at(5_000n + 2_500_000n + TOKEN_RENT),
        }).checks
      )
    ).toEqual([]);
  });
});

describe("what the launch wrote of itself", () => {
  /** The events the recorded launch `index` wrote, as the program writes them. */
  async function events(index: number) {
    const input = await launchInput(index);
    const record = input.record!;
    return {
      input,
      created: {
        mint: input.mint,
        pool: record.pool,
        position: record.position,
        tickSpacing: record.tickSpacing,
        floorTick: record.floorTick,
        topTick: record.topTick,
        floorSqrtPrice: record.floorSqrtPrice,
      },
      launched: {
        mint: input.mint,
        pool: record.pool,
        position: record.position,
        presaleTotal: input.presale,
        tokensBought: input.launchRecord!.tokensBought,
        liquidity: T.launchLiquidity,
        anchorLiquidity: 0n,
      },
    };
  }
  const CREATED_EVENT =
    "the pool's creation wrote its event, from the program's call to itself: the record's pool, position, range and floor price";
  const LAUNCHED_EVENT =
    "the launch wrote its event, from the program's call to itself: the frozen amount, the tokens bought, the launch liquidity, no anchor";
  const eventChecks = (
    { input, created, launched }: Awaited<ReturnType<typeof events>>,
    createdNow = true
  ) =>
    dlmmLaunchEventChecks({
      mint: input.mint,
      presale: input.presale,
      createdNow,
      record: input.record,
      launchRecord: input.launchRecord,
      created,
      launched,
    });

  test("every recorded launch's two events hold; with the pool created earlier, only the launch's", async () => {
    for (const index of vectors.launches.keys()) {
      const read = await events(index);
      expect(failedNames(eventChecks(read))).toEqual([]);
      expect(eventChecks(read, false).map(({ name }) => name)).toEqual([
        LAUNCHED_EVENT,
      ]);
    }
  });

  test("each fails on its own wrong event, or on none", async () => {
    const read = await events(5);
    expect(
      failedNames(
        eventChecks({
          ...read,
          created: { ...read.created, floorTick: T.floorTick + T.tickSpacing },
        })
      )
    ).toEqual([CREATED_EVENT]);
    expect(
      failedNames(eventChecks({ ...read, created: null as never }))
    ).toEqual([CREATED_EVENT]);
    for (const change of [
      { anchorLiquidity: 1n },
      { presaleTotal: read.launched.presaleTotal - 1n },
      { tokensBought: read.launched.tokensBought + 1n },
      { liquidity: T.launchLiquidity - 1n },
      { pool: OTHER },
    ])
      expect(
        failedNames(
          eventChecks({ ...read, launched: { ...read.launched, ...change } })
        )
      ).toEqual([LAUNCHED_EVENT]);
    expect(
      failedNames(eventChecks({ ...read, launched: null as never }))
    ).toEqual([LAUNCHED_EVENT]);
  });
});
