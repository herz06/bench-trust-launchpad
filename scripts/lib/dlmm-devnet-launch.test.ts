/**
 * The DLMM Pro launch's read-back of scripts/close-and-launch-devnet.ts
 * (dlmm-devnet-launch.ts) against launches the real programs made: the
 * pools, tick arrays and positions Bench's program left on mainnet's DLMM
 * Pro right after nine launches, from 0.001 to 10,000 SOL
 * (anchor/programs/bench/tests/fixtures/dlmm.vectors.json, written by
 * anchor/programs/bench/tests/dlmm_vectors.rs). Bench's own accounts
 * (settings, records, token state) are the ones those launches had, built
 * here from the record's addresses. Every check holds for each recorded
 * launch, and each fails on a state wrong in its own way. The calls a step
 * made and what the first step moved out of Bench's vault are read from
 * transactions built here; tests/dlmm-e2e holds the same functions to
 * launches that really ran. No network:
 *   bun test --conditions=react-server scripts/lib/dlmm-devnet-launch.test.ts
 */
import { describe, expect, test } from "bun:test";
import {
  address,
  getAddressEncoder,
  getBase64Encoder,
  getU64Encoder,
  type Address,
} from "@solana/kit";
import vectors from "../../anchor/programs/bench/tests/fixtures/dlmm.vectors.json";
import {
  AMM_DLMM_PRO,
  DLMM_CREATE_POOL_DISCRIMINATOR,
  DLMM_LAUNCH_DISCRIMINATOR,
  DLMM_POOL_DISCRIMINATOR,
  DLMM_SETTINGS_DISCRIMINATOR,
  DLMM_WITHDRAW_ALL_DISCRIMINATOR,
  BENCH_PROGRAM_ADDRESS,
  FILL_ORDERS_DISCRIMINATOR,
  FillPhase,
  LAUNCH_GUARD_TOKENS,
  OPEN_FILL_BOOK_DISCRIMINATOR,
  REVEAL_ORDERS_DISCRIMINATOR,
  SalePhase,
  type DlmmPool as DlmmPoolRecord,
  type DlmmSettings,
} from "../../app/generated/bench";
import { RECORDED_DLMM_CONFIG } from "../../app/lib/server/test-dlmm-launch";
import type { WatchInstruction } from "../../app/lib/chain/transactions";
import {
  DLMM_POOL_HEADER_SIZE,
  type DlmmSwapEvent,
} from "../../app/lib/dlmm/accounts";
import { findDlmmLaunchPoolAddress } from "../../app/lib/dlmm/addresses";
import { findDlmmPoolCreatorAddress } from "../../app/lib/dlmm/bench-addresses";
import { dlmmTemplateArguments } from "../../app/lib/dlmm/bench-settings";
import {
  dlmmOpeningSqrtPrice,
  dlmmPresaleTokens,
  dlmmTokensLiquidity,
} from "../../app/lib/dlmm/launch-template";
import {
  DLMM_PRO_PROGRAM_ADDRESS,
  EVENT_TAG,
  POOL_TYPE_LAUNCH,
  POOL_TYPE_STATIC,
} from "../../app/lib/dlmm/program";
import { sqrtPriceAtTick, tickAtSqrtPrice } from "../../app/lib/dlmm/ticks";
import {
  TOKEN_2022_PROGRAM_ADDRESS,
  TOKEN_PROGRAM_ADDRESS,
  WSOL_MINT_ADDRESS,
} from "../../app/lib/launch-addresses";
import { presaleFee, TOTAL_SUPPLY } from "../../app/lib/launch-template";
import { fillOrders } from "../../app/lib/trusted-sale/fill";
import { failedNames } from "./dlmm-devnet";
import {
  callsOf,
  dlmmBetweenStepsChecks,
  dlmmFirstStepChecks,
  dlmmLaunchCallsLine,
  dlmmFillChecks,
  dlmmLaunchChecks,
  dlmmLaunchCostChecks,
  dlmmLaunchEventChecks,
  dlmmLaunchPathOf,
  dlmmRecordAddressesOf,
  dlmmSettingsChecks,
  dlmmStepOf,
  dlmmSwapEventsOf,
  MAX_TRANSACTION_CALLS,
  ownInstructionsOf,
  vaultMovesOf,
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
/**
 * What the launches left in Bench's token vault: the pulls right after them
 * found 12 base units there (13 before the launch's guard, whose way into
 * the pool and out again leaves one in the pool's reserve).
 */
const VAULT_DUST = 12n;

const bytes = (base64: string) =>
  new Uint8Array(getBase64Encoder().encode(base64));
const dlmm = (data: Uint8Array): AccountData => ({
  owner: DLMM_PRO_PROGRAM_ADDRESS,
  data,
});
const key = (value: string) => getAddressEncoder().encode(address(value));
/** An address that is nobody's in these launches. */
const OTHER = address("11111111111111111111111111111112");
/** What a record names where it names no config: 32 zero bytes. */
const NO_CONFIG = address("11111111111111111111111111111111");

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

/** Bench's DLMM Pro settings as the admin set them for these launches: the template, and Bench's config. */
function settingsOf(): DlmmSettings {
  return {
    discriminator: DLMM_SETTINGS_DISCRIMINATOR,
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
    poolConfig: RECORDED_DLMM_CONFIG,
    reserved: new Uint8Array(32),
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
    config: RECORDED_DLMM_CONFIG,
    reserved: new Uint8Array(32),
  };
}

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
    poolCreator: await findDlmmPoolCreatorAddress(),
    presale,
    // The recorded launches are from before the fill: each bought with the whole sale.
    buy: presale,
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
    settings: settingsOf(),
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

/** DLMM Pro's tokens for `liquidity` at the floor, rounded up, as a deposit takes them. */
const tokensIn = (liquidity: bigint) => {
  const numerator = (liquidity << 64n) * (T.topSqrtPrice - T.floorSqrtPrice);
  const denominator = T.floorSqrtPrice * T.topSqrtPrice;
  return (numerator + denominator - 1n) / denominator;
};

/**
 * The recorded launch `index` as it goes where someone bought `held` base
 * units of the launch's guard between the two steps: the second step put in
 * what the vault then held, the supply less those and less the base unit
 * the guard's way in and out left in the pool, so the position holds that
 * much less liquidity; the sale bought along that curve, the price opened
 * where it left it, and the tokens are where DLMM Pro put them, but for the
 * buyer's. Byte edits: the pool's active liquidity at 328, its price at 360
 * and its tick at 560 (app/lib/dlmm/accounts.ts), the two ticks' net and
 * gross at 16 and 32, the position's first range at 144.
 */
async function afterAGuardBuy(
  index: number,
  held: bigint
): Promise<DlmmLaunchInput> {
  const input = await launchInput(index);
  const left = 1n;
  const supply = TOTAL_SUPPLY - left - held;
  const liquidity = dlmmTokensLiquidity(T, supply);
  const deposited = tokensIn(liquidity);
  const curve = {
    floorSqrtPrice: T.floorSqrtPrice,
    launchLiquidity: liquidity,
  };
  const bought = dlmmPresaleTokens(curve, input.buy);
  const opening = dlmmOpeningSqrtPrice(curve, input.buy);
  return {
    ...input,
    pool: edited(input.pool, (data) => {
      setU128(data, 328, liquidity);
      setU128(data, 360, opening);
      view(data).setInt32(560, tickAtSqrtPrice(opening), true);
    }),
    floorTickArray: edited(input.floorTickArray, (data) => {
      setI128(data, tickAt(data, T.floorTick) + 16, liquidity);
      setU128(data, tickAt(data, T.floorTick) + 32, liquidity);
    }),
    topTickArray: edited(input.topTickArray, (data) => {
      setI128(data, tickAt(data, T.topTick) + 16, -liquidity);
      setU128(data, tickAt(data, T.topTick) + 32, liquidity);
    }),
    position: edited(input.position, (data) => setU128(data, 144, liquidity)),
    launchRecord: { ...input.launchRecord!, tokensBought: bought },
    tokenVault: tokenAccount(OTHER, input.mint, OTHER, supply - deposited),
    reserveX: tokenAccount(OTHER, input.mint, OTHER, deposited + left - bought),
    payoutVault: tokenAccount(OTHER, input.mint, OTHER, bought),
  };
}

const LIVE = "the token is live, the frozen amount unchanged";
const LAUNCH_RECORD =
  "the launch record names DLMM Pro, the pool and the position of the token's DLMM record, no restart owed";
const RECORD =
  "the token's DLMM record names the pool's own accounts, a usable floor and the highest usable tick as its top";
const POOL_ADDRESS =
  "the token's pool is the pool of the token and wrapped SOL through the config its record names, at the one address they give";
const RECORD_TEMPLATE =
  "the pool was created with the template in Bench's DLMM settings, through the config they name";
const TOKENS =
  "the pool pairs the token with wrapped SOL, both classic SPL tokens, in the record's reserves";
const CREATOR =
  "the token state created the pool, through Bench's config: its partner the program's PDA, with no share";
const START = "the pool started at the floor's price, the floor tick's own";
const SPACING = "the pool's tick spacing is the template's";
const FEE_MODE =
  "fees in SOL only (OnlyY), counted in seconds, no fee for volatility";
const FEE_STEP = "the fee schedule is Bench's, with the template's step";
const CLOSED =
  "the pool is closed to everyone but the token state, with the template's target, not reached";
const RANGE =
  "the range runs from the floor tick to the top tick, with a launch's liquidity";
const BENCH_POOL = "the app reads it as a Bench pool, with the position";
const POSITION =
  "the position is the pool's, under Bench's NFT mint, its NFT held by the token state";
const POSITION_LIQUIDITY =
  "the position holds a launch's liquidity from the floor to the top, none locked or vesting, no other range";
const BOUGHT =
  "the trusted sale bought exactly what the curve gives at the position's liquidity";
const OPENING = "the opening price is the trusted sale's";
const SOL_HELD =
  "the position holds the trusted sale's SOL less the pool's 1.5% fee, to the lamport's rounding";
const SUPPLY_HELD =
  "the position holds the supply less what the trusted sale bought, less what the launch's guard cost and one unit of liquidity's rounding";
const ACCOUNTED =
  "every token is accounted for: Bench's vault keeps dust, the pool's reserve and the payout vault hold the rest but what someone bought of the launch's guard before the launch, the payout vault what the sale bought";
const HELPERS =
  "the launch's helper accounts are gone: its payer of rent, and its wrapped-SOL account";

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
    const checks = dlmmSettingsChecks(settingsOf());
    expect(failedNames(checks)).toEqual([]);
    expect(checks).toHaveLength(5);
    expect(checks[0].detail).toBe(RECORDED_DLMM_CONFIG);
    expect(checks[2].detail).toBe(
      "floor tick -53472, top tick 443616 at tick spacing 32; a token starts at 100.017488818 SOL of market cap (M0 100 SOL)"
    );
  });

  test("each fails on its own wrong setting", () => {
    const settings = settingsOf();
    const failed = (change: Partial<DlmmSettings>) =>
      failedNames(dlmmSettingsChecks({ ...settings, ...change }));
    // A starting market cap the rest of the template wasn't made from.
    expect(failed({ startingMarketCap: 2n * M0 })).toEqual([
      "the DLMM template in the settings is the one M0 gives: floor tick, top tick, the floor's price",
      "its fee step and its target follow from the floor's market cap",
      "its tick arrays, the pull's order and the pull's sale are the ones M0 gives",
    ]);
    expect(failed({ startingMarketCap: 0n, floorSqrtPrice: 0n })).toEqual([
      "Bench's DLMM Pro settings hold a template",
    ]);
    expect(failedNames(dlmmSettingsChecks(null))).toEqual([
      "Bench's DLMM Pro settings name the config its pools are created through",
      "Bench's DLMM Pro settings hold a template",
    ]);
    // No config yet: the template alone is no launch.
    expect(failed({ poolConfig: NO_CONFIG })).toEqual([
      "Bench's DLMM Pro settings name the config its pools are created through",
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

  test("settings that aren't ready say why, and what the admin does about it", () => {
    expect(
      dlmmSettingsChecks({ ...settingsOf(), poolConfig: NO_CONFIG })[0].detail
    ).toBe("none: the admin sets it (scripts/set-dlmm-config.ts)");
    const detail = (settings: DlmmSettings | null) =>
      dlmmSettingsChecks(settings)[1].detail;
    expect(detail(settingsOf())).toBe("ready");
    expect(detail(null)).toBe(
      "there are no DLMM Pro settings yet: the admin sets the template first (scripts/set-dlmm-template.ts)"
    );
    expect(
      detail({ ...settingsOf(), startingMarketCap: 0n, floorSqrtPrice: 0n })
    ).toBe(
      "no DLMM Pro template is set: the admin sets it first (scripts/set-dlmm-template.ts)"
    );
  });
});

describe("the addresses a token's DLMM record names", () => {
  for (const token of vectors.tokens)
    test(`${token.name}: the pool of its mint and wrapped SOL through Bench's config, and from that pool, its range and Bench's NFT mint the rest, as the recorded launch had them`, async () => {
      expect(
        await dlmmRecordAddressesOf(
          { pool: address(token.pool), config: RECORDED_DLMM_CONFIG, ...T },
          address(token.mint),
          address(token.tokenState),
          address(token.positionNftMint)
        )
      ).toEqual({
        pool: address(token.pool),
        reserveX: address(token.reserveX),
        reserveY: address(token.reserveY),
        oracle: address(token.oracle),
        position: address(token.position),
        positionNftAccount: address(token.positionNftAccount),
        tickArrayLower: address(token.floorTickArray),
        tickArrayUpper: address(token.topTickArray),
      });
    });

  test("a record that names no config, from before Bench's: the pair's launch pool", async () => {
    const token = tokenNamed("launch-3");
    const derived = await dlmmRecordAddressesOf(
      { pool: address(token.pool), config: NO_CONFIG, ...T },
      address(token.mint),
      address(token.tokenState),
      address(token.positionNftMint)
    );
    expect(derived?.pool).toBe(
      await findDlmmLaunchPoolAddress({
        mintA: address(token.mint),
        mintB: WSOL_MINT_ADDRESS,
      })
    );
    expect(derived?.pool).not.toBe(address(token.pool));
  });
});

describe("every recorded launch reads back", () => {
  for (const [index, launch] of vectors.launches.entries())
    test(`launches[${index}]: a trusted sale of ${launch.presaleLamports} lamports`, async () => {
      const input = await launchInput(index);
      const checks = dlmmLaunchChecks(input);
      expect(failedNames(checks)).toEqual([]);
      expect(checks).toHaveLength(22);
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

  test("a retired token's launch record, one of another pool, or one with a restart owed", async () => {
    for (const change of [
      // A retired token's record names the AMM Bench left (app/lib/amm/venue.ts).
      { amm: 0 },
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

  test("a pool that isn't the pair's pool through the config its record names", async () => {
    // The config and the two mints give another address than the record names.
    expect(
      await failing(3, (input) => ({
        ...input,
        derived: { ...input.derived!, pool: OTHER },
      }))
    ).toEqual([POOL_ADDRESS]);
    // A record around a pool at another address, as one through another
    // config would be, with everything that follows from that pool: the
    // record holds together and the launch record names its pool, so only
    // the address itself says that this isn't the pair's pool through the
    // config.
    const token = tokenNamed("launch-3");
    const elsewhere = (await dlmmRecordAddressesOf(
      { pool: OTHER, config: RECORDED_DLMM_CONFIG, ...T },
      address(token.mint),
      address(token.tokenState),
      address(token.positionNftMint)
    ))!;
    expect(elsewhere.pool).toBe(address(token.pool));
    const failed = await failing(3, (input) => ({
      ...input,
      record: { ...input.record!, ...elsewhere, pool: OTHER },
      launchRecord: { ...input.launchRecord!, pool: OTHER },
      derived: elsewhere,
    }));
    expect(failed).toContain(POOL_ADDRESS);
    expect(failed).not.toContain(RECORD);
    expect(failed).not.toContain(LAUNCH_RECORD);
  });

  test("a record that names another config than the pool was created through, or than the settings name", async () => {
    const token = tokenNamed("launch-3");
    const other = async (input: DlmmLaunchInput) => ({
      ...input,
      record: { ...input.record!, config: OTHER },
      derived: await dlmmRecordAddressesOf(
        { ...input.record!, config: OTHER },
        address(token.mint),
        address(token.tokenState),
        address(token.positionNftMint)
      ),
    });
    expect(
      failedNames(dlmmLaunchChecks(await other(await launchInput(3))))
    ).toEqual([POOL_ADDRESS, RECORD_TEMPLATE]);
    // A pool created earlier keeps its config, whatever the settings name now.
    expect(
      await failing(3, (input) => ({
        ...input,
        settings: { ...input.settings!, poolConfig: OTHER },
      }))
    ).toEqual([RECORD_TEMPLATE]);
    expect(
      failedNames(
        dlmmLaunchChecks({
          ...(await launchInput(3)),
          settings: { ...settingsOf(), poolConfig: OTHER },
          createdNow: false,
        })
      )
    ).toEqual([]);
  });

  test("a pool created by someone else, with another partner or none, with a partner's share, or of another kind", async () => {
    for (const edit of [
      // The creator, the partner, the partner's share (a u16) and the pool's type.
      (data: Uint8Array) => data.set(key(OTHER), 136),
      (data: Uint8Array) => data.set(key(OTHER), 280),
      (data: Uint8Array) => data.set(key(NO_CONFIG), 280),
      (data: Uint8Array) => view(data).setUint16(568, 1, true),
      (data: Uint8Array) => (data[570] = POOL_TYPE_LAUNCH),
      (data: Uint8Array) => (data[570] = POOL_TYPE_STATIC),
    ])
      expect(
        await failing(3, (input) => ({
          ...input,
          pool: edited(input.pool, edit),
        }))
      ).toEqual([CREATOR]);
    // Another program's PDA as the partner.
    expect(
      await failing(3, (input) => ({ ...input, poolCreator: OTHER }))
    ).toEqual([CREATOR]);
  });

  test("the recorded pools are pools through Bench's config: the detail says so", async () => {
    const creator = dlmmLaunchChecks(await launchInput(3)).find(
      ({ name }) => name === CREATOR
    );
    expect(creator?.detail).toBe(
      "pool type 1 (1 is a pool through a dynamic config, 2 a launch pool), the program's PDA its partner, a partner's share of 0 bps"
    );
  });

  test("a pool from before Bench's config, as its record says: the pair's launch pool, with no partner", async () => {
    // The recorded pool, made over into a launch pool with no partner, and
    // its record naming no config (the address math is left out: the
    // recorded pool's address is its config's).
    const input = await launchInput(3);
    const legacy: DlmmLaunchInput = {
      ...input,
      record: { ...input.record!, config: NO_CONFIG },
      pool: edited(input.pool, (data) => {
        data.set(key(NO_CONFIG), 280);
        data[570] = POOL_TYPE_LAUNCH;
      }),
      createdNow: false,
    };
    const checks = dlmmLaunchChecks(legacy);
    expect(failedNames(checks)).toEqual([]);
    expect(checks.map(({ name }) => name)).toContain(
      "the token's pool is the launch pool of the token and wrapped SOL, at the one address the two mints give (its record names no config: a pool from before Bench's)"
    );
    expect(
      checks.find(({ name }) =>
        name.startsWith("the token state created the pool")
      )
    ).toMatchObject({
      name: "the token state created the pool, as a launch pool with no partner",
      detail:
        "pool type 2 (1 is a pool through a dynamic config, 2 a launch pool), no partner, a partner's share of 0 bps",
    });
    // A pool through a config doesn't pass for one.
    expect(
      failedNames(dlmmLaunchChecks({ ...legacy, pool: input.pool }))
    ).toEqual([
      "the token state created the pool, as a launch pool with no partner",
    ]);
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

  test("a launch after someone bought of the guard between the two steps: less liquidity, the sale's tokens along its curve, the buyer's tokens accounted for", async () => {
    // About half the guard for 0.005 SOL, nearly all of it for 0.47 SOL,
    // all but five thousandths of a token for 1,000 SOL
    // (anchor/programs/bench/tests/dlmm_outsiders.rs), and the whole of it.
    for (const held of [
      508_374_626n,
      989_816_947n,
      999_995_151n,
      LAUNCH_GUARD_TOKENS - 1n,
    ]) {
      const input = await afterAGuardBuy(5, held);
      expect(
        view(input.position!.data).getBigUint64(144, true) < T.launchLiquidity
      ).toBe(true);
      const checks = dlmmLaunchChecks(input);
      expect({ held, failed: failedNames(checks) }).toEqual({
        held,
        failed: [],
      });
      const accounted = checks.find(({ name }) => name === ACCOUNTED)!;
      expect(accounted.detail).toContain(
        `${held} held by whoever bought them of the launch's guard`
      );
      // The sale bought fewer tokens than on the whole supply's liquidity.
      expect(input.launchRecord!.tokensBought).toBeLessThan(
        BigInt(vectors.launches[5].tokensBought)
      );
    }
    // Tokens gone elsewhere as well: a hundred base units more than the
    // liquidity says someone bought.
    const input = await afterAGuardBuy(5, 508_374_626n);
    expect(
      failedNames(
        dlmmLaunchChecks({
          ...input,
          reserveX: edited(input.reserveX, (data) =>
            view(data).setBigUint64(
              64,
              view(data).getBigUint64(64, true) - 100n,
              true
            )
          ),
        })
      )
    ).toEqual([ACCOUNTED]);
    // More than the guard bought: less liquidity than any launch leaves.
    const beyond = await afterAGuardBuy(5, LAUNCH_GUARD_TOKENS + 10_000n);
    // The SOL the position holds is still what its own liquidity and price
    // say: that check reads no template.
    expect(failedNames(dlmmLaunchChecks(beyond))).toEqual([
      RANGE,
      POSITION_LIQUIDITY,
      BOUGHT,
      OPENING,
      SUPPLY_HELD,
      ACCOUNTED,
    ]);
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
  const open = bench(Uint8Array.from(OPEN_FILL_BOOK_DISCRIMINATOR));
  const reveal = bench(Uint8Array.from(REVEAL_ORDERS_DISCRIMINATOR));
  const fill = bench(Uint8Array.from(FILL_ORDERS_DISCRIMINATOR));

  test("one transaction, two, or the second step alone", () => {
    expect(dlmmLaunchPathOf([[create, launch]])).toBe("one-transaction");
    expect(dlmmLaunchPathOf([[other, create, launch]])).toBe("one-transaction");
    expect(dlmmLaunchPathOf([[create], [launch]])).toBe("two-transactions");
    expect(dlmmLaunchPathOf([[launch]])).toBe("second-step-alone");
  });

  test("the fill's transactions and the fill inside the launch's are no step of it", () => {
    expect(
      dlmmLaunchPathOf([
        [open, open],
        [reveal],
        [reveal],
        [create, fill, launch],
      ])
    ).toBe("one-transaction");
    expect(
      dlmmLaunchPathOf([[open], [reveal], [create], [fill], [fill], [launch]])
    ).toBe("two-transactions");
    expect(dlmmLaunchPathOf([[reveal], [fill, launch]])).toBe(
      "second-step-alone"
    );
    // Only the fill's: nothing launched.
    expect(dlmmLaunchPathOf([[open], [reveal]])).toBeNull();
    // Another program's instruction with a fill's bytes is no fill.
    expect(
      dlmmLaunchPathOf([
        [{ programAddress: OTHER, data: fill.data }, create, launch],
      ])
    ).toBe("one-transaction");
    expect(
      dlmmLaunchPathOf([[{ programAddress: OTHER, data: fill.data }]])
    ).toBeNull();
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

/** An instruction that ran: `programAddress` called with `accounts` and `data`. */
const ran = (
  programAddress: Address,
  accounts: readonly Address[],
  data: readonly number[]
): WatchInstruction => ({
  programAddress,
  accounts,
  data: Uint8Array.from(data),
});
/** The node's list of the calls made inside the transaction's own instruction `index`: only their number is read. */
const called = (index: number, count: number) => ({
  index,
  instructions: Array.from({ length: count }, () => ({
    programIdIndex: 0,
    accounts: [],
    data: "",
  })),
});
const MINT = address(vectors.tokens[0].mint);
/**
 * A launch step for `mint`: today's (the pool's creation 28 accounts, the
 * mint at 5 and the wrapped-SOL mint at 6; the launch 29, the mint at 4,
 * the close's fill book at 26), or the oldest build's (29 each, the global
 * settings at 1, the mint at 5 and the System Program at 26: app/lib/dlmm/
 * launch-steps.ts).
 */
const step = (
  discriminator: Uint8Array,
  mint: Address = MINT,
  previous = false
) => {
  const launch = discriminator.every(
    (byte, at) => byte === DLMM_LAUNCH_DISCRIMINATOR[at]
  );
  const accounts = Array.from(
    { length: previous || launch ? 29 : 28 },
    (): Address => OTHER
  );
  if (previous) {
    accounts[5] = mint;
    accounts[26] = address("11111111111111111111111111111111");
  } else if (launch) accounts[4] = mint;
  else {
    accounts[5] = mint;
    accounts[6] = WSOL_MINT_ADDRESS;
  }
  return ran(BENCH_PROGRAM_ADDRESS, accounts, [...discriminator]);
};

describe("the calls each step made", () => {
  const create = step(Uint8Array.from(DLMM_CREATE_POOL_DISCRIMINATOR));
  const launch = step(Uint8Array.from(DLMM_LAUNCH_DISCRIMINATOR));
  const inside = (tag: number) => ran(TOKEN_PROGRAM_ADDRESS, [OTHER], [tag]);

  test("each of a transaction's own instructions with the calls made inside it, as the node groups them", () => {
    const all = [create, inside(1), inside(2), inside(3), launch, inside(4)];
    const own = ownInstructionsOf(all, [called(0, 3), called(1, 1)]);
    expect(own?.map(callsOf)).toEqual([4, 2]);
    expect(own?.[0].called).toEqual([inside(1), inside(2), inside(3)]);
    expect(own?.[1].called).toEqual([inside(4)]);
    expect(own?.[1].data).toEqual(launch.data);
    // An instruction that called nothing has no group of its own.
    expect(
      ownInstructionsOf([create, launch, inside(4)], [called(1, 1)])?.map(
        callsOf
      )
    ).toEqual([1, 2]);
    expect(ownInstructionsOf([], [])).toEqual([]);
  });

  test("nothing can be said where the node gave no calls, or the two lists don't add up", () => {
    const all = [create, inside(1), launch];
    expect(ownInstructionsOf(null, [called(0, 1)])).toBeNull();
    expect(ownInstructionsOf(all, null)).toBeNull();
    expect(ownInstructionsOf(all, undefined)).toBeNull();
    // Three calls listed inside the first, where only two instructions follow it.
    expect(ownInstructionsOf(all, [called(0, 3)])).toBeNull();
  });

  test("in words: each step's calls, and how many of a transaction's 64 they are together", () => {
    expect(MAX_TRANSACTION_CALLS).toBe(64);
    const both = ownInstructionsOf(
      [
        create,
        ...Array.from({ length: 41 }, () => inside(0)),
        launch,
        ...Array.from({ length: 17 }, () => inside(0)),
      ],
      [called(0, 41), called(1, 17)]
    )!;
    expect(dlmmLaunchCallsLine(both)).toBe(
      "the pool's creation made 42 call(s), the launch made 18 call(s): 60 of the 64 a transaction may make"
    );
    expect(dlmmLaunchCallsLine(ownInstructionsOf([launch], [])!)).toBe(
      "the launch made 1 call(s): 1 of the 64 a transaction may make"
    );
    // Anything that isn't one of Bench's two launch steps.
    expect(
      dlmmLaunchCallsLine(
        ownInstructionsOf([inside(0), create], [called(1, 0)])!
      )
    ).toBe(
      "another instruction made 1 call(s), the pool's creation made 1 call(s): 2 of the 64 a transaction may make"
    );
    expect(dlmmLaunchCallsLine(both, OTHER)).toBe(
      "another instruction made 42 call(s), another instruction made 18 call(s): 60 of the 64 a transaction may make"
    );
  });

  test("the one step of a kind for a token among a launch's own instructions", () => {
    const own = ownInstructionsOf([create, inside(1), launch], [called(0, 1)])!;
    expect(dlmmStepOf(own, MINT, "create-pool")).toBe(own[0]);
    expect(dlmmStepOf(own, MINT, "launch")).toBe(own[1]);
    // Another token's, another program's, none, or more than one.
    expect(dlmmStepOf(own, OTHER, "create-pool")).toBeNull();
    expect(dlmmStepOf(own, MINT, "create-pool", OTHER)).toBeNull();
    expect(dlmmStepOf([own[1]], MINT, "create-pool")).toBeNull();
    expect(dlmmStepOf([own[0], own[0]], MINT, "create-pool")).toBeNull();
    // A token launched before the upgrade: the previous build's steps, the
    // mint one place further, are its steps the same.
    const before = ownInstructionsOf(
      [
        step(Uint8Array.from(DLMM_CREATE_POOL_DISCRIMINATOR), MINT, true),
        inside(1),
        step(Uint8Array.from(DLMM_LAUNCH_DISCRIMINATOR), MINT, true),
      ],
      [called(0, 1)]
    )!;
    expect(dlmmStepOf(before, MINT, "create-pool")).toBe(before[0]);
    expect(dlmmStepOf(before, MINT, "launch")).toBe(before[1]);
  });
});

describe("what the first step did with Bench's vault", () => {
  const VAULT = address(vectors.tokens[0].reserveX);
  const SHOWN = address(vectors.tokens[0].reserveY);
  /** The pool's token reserve, where the launch's guard goes. */
  const RESERVE = address(vectors.tokens[1].reserveX);
  const amount = (value: bigint) => [...getU64Encoder().encode(value)];
  /** SPL Token's Transfer (source, destination, authority) and TransferChecked (source, mint, destination, authority). */
  const transfer = (from: Address, to: Address, value: bigint) =>
    ran(TOKEN_PROGRAM_ADDRESS, [from, to, OTHER], [3, ...amount(value)]);
  const transferChecked = (from: Address, to: Address, value: bigint) =>
    ran(
      TOKEN_PROGRAM_ADDRESS,
      [from, MINT, to, OTHER],
      [12, ...amount(value), 6]
    );
  /** Calls that take a unit out of the vault and put it back, as the first step did before Bench had its config: the unit out, DLMM Pro's call, the unit back, the two accounts closed. */
  const proof = [
    transfer(VAULT, SHOWN, 1n),
    ran(DLMM_PRO_PROGRAM_ADDRESS, [OTHER, MINT, SHOWN], [93, 7, 113]),
    transfer(SHOWN, VAULT, 1n),
    ran(TOKEN_PROGRAM_ADDRESS, [SHOWN, OTHER, OTHER], [9]),
  ];
  /** What DLMM Pro takes of the vault for the launch's guard at the recorded template (tests/common/dlmm.rs: GUARD_TOKENS_IN). */
  const GUARD_IN = 999_999_988n;
  /** Today's first step: DLMM Pro's calls, the guard's tokens out of the vault into the pool's reserve among them. */
  const created = [
    ran(DLMM_PRO_PROGRAM_ADDRESS, [OTHER, MINT, OTHER], [149, 82, 72]),
    ran(TOKEN_PROGRAM_ADDRESS, [SHOWN, OTHER, OTHER], [9]),
    ran(DLMM_PRO_PROGRAM_ADDRESS, [OTHER, VAULT, RESERVE], [55, 9, 7]),
    transferChecked(VAULT, RESERVE, GUARD_IN),
  ];
  /** The first step before the launch's guard: nothing out of the vault. */
  const unguarded = created.slice(0, 2);
  const BEFORE = "before the launch Bench's vault held the whole supply";
  const UNIT =
    "the first step moved only the launch's guard out of Bench's vault, into the pool's token reserve, and nothing back";

  test("what a step's calls moved out of the vault and back into it, and where to", () => {
    expect(vaultMovesOf(proof, VAULT)).toEqual({
      out: 1n,
      back: 1n,
      outTo: [SHOWN],
    });
    expect(vaultMovesOf([], VAULT)).toEqual({ out: 0n, back: 0n, outTo: [] });
    expect(
      vaultMovesOf(
        [
          transferChecked(VAULT, SHOWN, 5n),
          transfer(VAULT, SHOWN, 2n),
          transferChecked(SHOWN, VAULT, 3n),
        ],
        VAULT
      )
    ).toEqual({ out: 7n, back: 3n, outTo: [SHOWN] });
    expect(
      vaultMovesOf(
        [
          transfer(VAULT, RESERVE, 5n),
          transfer(VAULT, SHOWN, 2n),
          transfer(VAULT, RESERVE, 1n),
        ],
        VAULT
      )
    ).toEqual({ out: 8n, back: 0n, outTo: [RESERVE, SHOWN] });
    // Transfers between other accounts, and another program naming the vault.
    expect(
      vaultMovesOf(
        [transfer(SHOWN, OTHER, 9n), ran(OTHER, [VAULT], [3, ...amount(9n)])],
        VAULT
      )
    ).toEqual({ out: 0n, back: 0n, outTo: [] });
  });

  test("nothing is said where the Token program did anything else with the vault", () => {
    // A burn from it, an approval over it, a transfer it only signs for, a transfer cut short.
    for (const other of [
      ran(TOKEN_PROGRAM_ADDRESS, [VAULT, MINT, OTHER], [8, ...amount(1n)]),
      ran(TOKEN_PROGRAM_ADDRESS, [VAULT, OTHER, OTHER], [4, ...amount(1n)]),
      ran(TOKEN_PROGRAM_ADDRESS, [SHOWN, OTHER, VAULT], [3, ...amount(1n)]),
      ran(TOKEN_PROGRAM_ADDRESS, [VAULT, SHOWN, OTHER], [3, 1]),
    ])
      expect(vaultMovesOf([...proof, other], VAULT)).toBeNull();
  });

  test("the first step, where this run sent it: the whole supply before it, the guard out into the pool's reserve, nothing back", () => {
    const moves = vaultMovesOf(created, VAULT);
    expect(moves).toEqual({ out: GUARD_IN, back: 0n, outTo: [RESERVE] });
    const checks = dlmmFirstStepChecks({
      vaultBefore: TOTAL_SUPPLY,
      moves,
      reserveX: RESERVE,
    });
    expect(checks.map(({ name }) => name)).toEqual([BEFORE, UNIT]);
    expect(failedNames(checks)).toEqual([]);
    expect(checks[1].detail).toBe(
      `999999988 base unit(s) out to ${RESERVE}, 0 back`
    );
    const failed = (
      input: Omit<Parameters<typeof dlmmFirstStepChecks>[0], "reserveX">
    ) => failedNames(dlmmFirstStepChecks({ ...input, reserveX: RESERVE }));
    expect(failed({ vaultBefore: TOTAL_SUPPLY - 1n, moves })).toEqual([BEFORE]);
    expect(failed({ vaultBefore: null, moves })).toEqual([BEFORE]);
    // The whole guard is the most it may take.
    expect(
      failed({
        vaultBefore: TOTAL_SUPPLY,
        moves: { out: LAUNCH_GUARD_TOKENS, back: 0n, outTo: [RESERVE] },
      })
    ).toEqual([]);
    for (const wrong of [
      // A unit lent and put back, as before Bench's config; nothing out, as
      // before the guard; a unit more than the guard; the guard elsewhere,
      // or partly; a unit put back; the calls unread.
      vaultMovesOf(proof, VAULT),
      vaultMovesOf(unguarded, VAULT),
      { out: LAUNCH_GUARD_TOKENS + 1n, back: 0n, outTo: [RESERVE] },
      { out: GUARD_IN, back: 0n, outTo: [SHOWN] },
      { out: GUARD_IN, back: 0n, outTo: [RESERVE, SHOWN] },
      { out: GUARD_IN, back: 1n, outTo: [RESERVE] },
      null,
    ])
      expect(failed({ vaultBefore: TOTAL_SUPPLY, moves: wrong })).toEqual([
        UNIT,
      ]);
    expect(
      dlmmFirstStepChecks({
        vaultBefore: TOTAL_SUPPLY,
        moves: null,
        reserveX: RESERVE,
      })[1].detail
    ).toBe("the step's calls couldn't be read");
  });

  test("between the steps, where the pool was created earlier: the supply in the vault but for the guard, the launch's wrapped-SOL account there", () => {
    const LEFT =
      "the first step left the supply in Bench's vault but for the launch's guard, which it put into the pool";
    const WSOL =
      "the first step left the launch's wrapped-SOL account for the second step: a wrapped-SOL account of the launch's payer";
    const PAYER = address(vectors.tokens[0].oracle);
    const wsol = (
      amount = 0n,
      owner: Address = PAYER,
      mint: Address = WSOL_MINT_ADDRESS
    ) => tokenAccount(TOKEN_PROGRAM_ADDRESS, mint, owner, amount);
    const between = (
      vaultTokens: bigint | null,
      account: AccountData | null = wsol()
    ) =>
      dlmmBetweenStepsChecks({
        vaultTokens,
        wsol: account,
        launchPayer: PAYER,
      });
    const checks = between(TOTAL_SUPPLY - GUARD_IN);
    expect(checks.map(({ name }) => name)).toEqual([LEFT, WSOL]);
    expect(failedNames(checks)).toEqual([]);
    expect(checks[0].detail).toBe(
      `${TOTAL_SUPPLY - GUARD_IN} base units, 999999988 in the pool`
    );
    expect(checks[1].detail).toBe("");
    // Lamports someone sent to its address before the first step are
    // wrapped SOL in it.
    const sent = between(TOTAL_SUPPLY - GUARD_IN, wsol(12_345n));
    expect(failedNames(sent)).toEqual([]);
    expect(sent[1].detail).toContain("sent there by someone");
    // The whole guard at the most.
    expect(failedNames(between(TOTAL_SUPPLY - LAUNCH_GUARD_TOKENS))).toEqual(
      []
    );
    // The whole supply, as a first step from before the guard left it; more
    // than the guard out; nothing read.
    for (const vaultTokens of [
      TOTAL_SUPPLY,
      TOTAL_SUPPLY - LAUNCH_GUARD_TOKENS - 1n,
      null,
    ])
      expect(failedNames(between(vaultTokens))).toEqual([LEFT]);
    // No account; someone else's; another mint's; another program's; an
    // address that only holds lamports.
    for (const account of [
      null,
      wsol(0n, OTHER),
      wsol(0n, PAYER, MINT),
      { ...wsol(), owner: DLMM_PRO_PROGRAM_ADDRESS },
      // (The System Program's address is all zeroes, as is "no config".)
      { owner: NO_CONFIG, data: new Uint8Array(0) },
    ])
      expect(failedNames(between(TOTAL_SUPPLY - GUARD_IN, account))).toEqual([
        WSOL,
      ]);
    expect(between(TOTAL_SUPPLY - GUARD_IN, null)[1].detail).toBe(
      "nothing there"
    );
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
    // `launch_payer`, `launch_tokens` and `launch_wsol`: nothing before, nothing after.
    helpers: [
      { before: 0n, after: 0n },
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
        { before: LEAST, after: 0n },
        { before: 0n, after: 0n },
      ],
      reserveY: {
        before: TOKEN_RENT + 7n,
        after: TOKEN_RENT + 7n + SOL,
        wrappedAfter: SOL + 7n,
      },
    };
    const spent = rents + base.fees - LEAST - 2n * LEAST - TOKEN_RENT;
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
  /** DLMM Pro's event of a launch's buy as a pool through Bench's config writes it: a tenth of the pool's fee Meteora's, the rest the position's. */
  function buyOf(input: DlmmLaunchInput): DlmmSwapEvent {
    const fee = presaleFee(input.buy);
    const meteora = fee / 10n;
    return {
      pool: input.record!.pool,
      preTickId: T.floorTick,
      postTickId: T.floorTick,
      preSqrtPrice: T.floorSqrtPrice,
      postSqrtPrice: T.floorSqrtPrice,
      swapForY: false,
      amountIn: input.buy,
      amountLeft: 0n,
      amountOut: input.launchRecord!.tokensBought,
      transferFeeIn: 0n,
      transferFeeOut: 0n,
      mmFee: fee - meteora,
      protocolFee: meteora,
      limitOrderFee: 0n,
      hostFee: 0n,
      partnerFee: 0n,
      feesOnInput: true,
      feesOnTokenX: false,
    };
  }

  /** The events the recorded launch `index` wrote, as the program writes them, and DLMM Pro's of its buy. */
  async function events(index: number) {
    const input = await launchInput(index);
    const record = input.record!;
    return {
      input,
      swaps: [buyOf(input)],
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
        presaleTotal: input.buy,
        tokensBought: input.launchRecord!.tokensBought,
        liquidity: T.launchLiquidity,
        anchorLiquidity: 0n,
        refunds: input.presale - input.buy,
      },
    };
  }
  const CREATED_EVENT =
    "the pool's creation wrote its event, from the program's call to itself: the record's pool, position, range and floor price";
  const LAUNCHED_EVENT =
    "the launch wrote its event, from the program's call to itself: what it bought with and moved for the refunds, the tokens bought, a launch's liquidity and what it buys, no anchor";
  const BUY_EVENT =
    "DLMM Pro's event of the trusted sale's buy: what the launch bought with in, the tokens bought out, and of the pool's fee a tenth Meteora's, nothing a referral's or a partner's";
  const eventChecks = (
    { input, created, launched, swaps }: Awaited<ReturnType<typeof events>>,
    createdNow = true
  ) =>
    dlmmLaunchEventChecks({
      mint: input.mint,
      presale: input.presale,
      buy: input.buy,
      createdNow,
      record: input.record,
      launchRecord: input.launchRecord,
      created,
      launched,
      swaps,
    });

  test("every recorded launch's events hold; with the pool created earlier, the launch's and the buy's", async () => {
    for (const index of vectors.launches.keys()) {
      const read = await events(index);
      expect(eventChecks(read).map(({ name }) => name)).toEqual([
        CREATED_EVENT,
        LAUNCHED_EVENT,
        BUY_EVENT,
      ]);
      expect(failedNames(eventChecks(read))).toEqual([]);
      expect(eventChecks(read, false).map(({ name }) => name)).toEqual([
        LAUNCHED_EVENT,
        BUY_EVENT,
      ]);
    }
  });

  test("the buy's event fails on Meteora's share as a launch pool has it, on a referral's or a partner's share, on another amount, and on none or two", async () => {
    const read = await events(5);
    const [buy] = read.swaps;
    const fee = presaleFee(read.input.presale);
    for (const change of [
      // A fifth of the fee: Meteora's share in a launch pool.
      { protocolFee: fee / 5n, mmFee: fee - fee / 5n },
      { hostFee: 1n, protocolFee: buy.protocolFee - 1n },
      { partnerFee: 1n, protocolFee: buy.protocolFee - 1n },
      { limitOrderFee: 1n },
      { amountIn: buy.amountIn - 1n },
      { amountLeft: 1n },
      { amountOut: buy.amountOut + 1n },
      { swapForY: true },
      { feesOnInput: false },
    ])
      expect(
        failedNames(eventChecks({ ...read, swaps: [{ ...buy, ...change }] }))
      ).toEqual([BUY_EVENT]);
    expect(failedNames(eventChecks({ ...read, swaps: [] }))).toEqual([
      BUY_EVENT,
    ]);
    expect(failedNames(eventChecks({ ...read, swaps: [buy, buy] }))).toEqual([
      BUY_EVENT,
    ]);
    expect(eventChecks({ ...read, swaps: [] })[2].detail).toBe(
      "0 swap events of the pool"
    );
    // What the event said of the fee, beside what was expected.
    const fifth = { ...buy, protocolFee: fee / 5n, mmFee: fee - fee / 5n };
    expect(eventChecks({ ...read, swaps: [fifth] })[2].detail).toBe(
      `a fee of ${fee} lamports (${fee} expected): ${fee / 5n} Meteora's (${fee / 10n} expected), ${fee - fee / 5n} the position's, 0 a referral's, 0 a partner's`
    );
    // A pool from before Bench's config, as its record says: a fifth is
    // Meteora's there, and a tenth isn't.
    const legacy = {
      ...read,
      input: {
        ...read.input,
        record: { ...read.input.record!, config: NO_CONFIG },
      },
    };
    expect(failedNames(eventChecks({ ...legacy, swaps: [fifth] }))).toEqual([]);
    expect(eventChecks({ ...legacy, swaps: [fifth] })[2].name).toBe(
      BUY_EVENT.replace("a tenth", "a fifth")
    );
    expect(failedNames(eventChecks({ ...legacy, swaps: [buy] }))).toEqual([
      BUY_EVENT.replace("a tenth", "a fifth"),
    ]);
  });

  test("DLMM Pro's swap events of a pool, from its calls to itself: the recorded trades' own bytes", () => {
    const hex = (text: string) =>
      Uint8Array.from(text.match(/../g)!.map((byte) => parseInt(byte, 16)));
    const landed = vectors.trades.filter((trade) => trade.landed);
    expect(landed.length).toBeGreaterThan(20);
    for (const trade of landed) {
      const pool = address(tokenNamed(trade.token).pool);
      const event = trade.event!;
      const written: WatchInstruction = {
        programAddress: DLMM_PRO_PROGRAM_ADDRESS,
        accounts: [OTHER],
        data: Uint8Array.from([...EVENT_TAG, ...hex(event.bytes)]),
      };
      const read = dlmmSwapEventsOf(
        [
          // The swap itself, another program writing the same bytes, and the event.
          { ...written, data: Uint8Array.from([248, 198, 158]) },
          { ...written, programAddress: OTHER },
          written,
        ],
        pool
      );
      expect(read).toHaveLength(1);
      expect(read[0]).toMatchObject({
        pool,
        swapForY: event.swapForY,
        amountIn: BigInt(event.amountIn),
        amountOut: BigInt(event.amountOut),
        mmFee: BigInt(event.mmFee),
        protocolFee: BigInt(event.protocolFee),
        hostFee: BigInt(event.hostFee),
        partnerFee: BigInt(event.partnerFee),
      });
      // Another pool's swaps aren't this pool's.
      expect(dlmmSwapEventsOf([written], OTHER)).toEqual([]);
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
      // Refunds where the fill took the whole sale.
      { refunds: 1n },
      { presaleTotal: read.launched.presaleTotal - 1n },
      { tokensBought: read.launched.tokensBought + 1n },
      // A launch's liquidity whose curve gives other tokens; more than the
      // whole supply's; less than any launch leaves.
      { liquidity: T.launchLiquidity - 1n },
      { liquidity: T.launchLiquidity + 1n },
      {
        liquidity:
          dlmmTokensLiquidity(T, TOTAL_SUPPLY - LAUNCH_GUARD_TOKENS) - 1n,
      },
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

describe("the fill's read-back (step 15)", () => {
  const RENT = 2_227_200n;
  // Two orders: the second's level is reached when the sale holds 0.25 SOL.
  const orders = [
    { amount: SOL / 2n, level: (1n << 64n) - 1n },
    { amount: SOL / 4n, level: SOL / 4n },
  ];
  const presale = orders[0].amount + orders[1].amount;
  const model = fillOrders(orders, T.floorSqrtPrice);
  const input = () => ({
    presale,
    depositors: 2,
    filledTotal: model.total,
    floorSqrtPrice: T.floorSqrtPrice,
    book: {
      phase: FillPhase.Launched,
      capacity: 2,
      count: 2,
      total: model.total,
      totalWeight: model.totalWeight,
      refunds: presale - model.total,
    },
    orders: orders.map((order, i) => ({
      ticket: i === 0 ? MINT : OTHER,
      ...order,
      fill: model.fills[i],
      weight: model.weights[i],
    })),
    bookLamports: RENT + (presale - model.total),
    bookRent: RENT,
    unrevealedAllowed: false,
  });
  const BOOK =
    "the fill's book: launched, with every order of the sale (or what was revealed by the deadline), its total what the launch bought with, the rest of the sale in it for the refunds";
  const MODEL =
    "the program's fill is the app's model of it, order by order: each order's fill and its share of the tokens";

  test("a launched book holding the fill's total, the refunds and the model's fill: both checks hold", () => {
    expect(model.total).toBe(SOL / 2n + SOL / 8n);
    expect(failedNames(dlmmFillChecks(input()))).toEqual([]);
  });

  test("the book's checks fail on a book not launched, an order missing before the deadline, another total, other refunds or other lamports; one order missing after the deadline is allowed", () => {
    const failing = (change: (value: ReturnType<typeof input>) => void) => {
      const value = input();
      change(value);
      return failedNames(dlmmFillChecks(value));
    };
    expect(failing((v) => (v.book.phase = FillPhase.Filled))).toEqual([BOOK]);
    expect(failing((v) => (v.book.count = 1))).toEqual([BOOK]);
    expect(failing((v) => (v.filledTotal += 1n))).toEqual([BOOK]);
    expect(failing((v) => (v.book.refunds -= 1n))).toEqual([BOOK]);
    expect(failing((v) => (v.bookLamports += 1n))).toEqual([BOOK]);
    expect(failing((v) => (v.depositors = 3))).toEqual([BOOK]);
    expect(failing((v) => (v.book = null as never))).toEqual([BOOK, MODEL]);
    // After the deadline the fill ran with fewer orders: the book holds.
    expect(
      failing((v) => {
        v.book.count = 1;
        v.unrevealedAllowed = true;
      })
    ).toEqual([]);
  });

  test("the model's check fails on an order's fill or weight one off, another total weight, or no floor to work it out from", () => {
    const failing = (change: (value: ReturnType<typeof input>) => void) => {
      const value = input();
      change(value);
      return failedNames(dlmmFillChecks(value));
    };
    expect(failing((v) => (v.orders[1].fill -= 1n))).toEqual([MODEL]);
    expect(failing((v) => (v.orders[0].weight += 1n))).toEqual([MODEL]);
    expect(failing((v) => (v.book.totalWeight += 1n))).toEqual([MODEL]);
    expect(failing((v) => (v.floorSqrtPrice = null as never))).toEqual([MODEL]);
  });
});
