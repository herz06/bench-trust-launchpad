/**
 * The read-back of a Bench token's launch on Meteora DLMM Pro, for
 * scripts/close-and-launch-devnet.ts: independent of the launcher's own
 * (app/lib/server/dlmm-launch-chain.ts: verifyDlmmLaunch), which the script
 * runs too. Every check is a pure function of what the script read right
 * after the launch: Bench's DLMM Pro settings, the token's DLMM Pro record
 * (`["dlmm_pool", mint]`), its launch record and token state, the pool, its
 * two tick arrays, the position and its NFT's account, and the token
 * accounts of the supply (docs/dlmm-pro.md, section 2, items 1 and 2).
 *
 * A token's pool is the pool of the token and wrapped SOL through Bench's
 * config, the one its DLMM Pro record names: its address follows from the
 * config and the two mints, DLMM Pro creates it only for the config's pool
 * creator authority (the program's PDA `["dlmm_pool_creator"]`, which signs
 * inside the first step), and its partner is that PDA with no share, so
 * Meteora keeps a tenth of each trading fee and none of that tenth is a
 * partner's. The first step leaves Bench's vault alone. (A token whose pool
 * was created before Bench had its config keeps its launch pool: its record
 * names no config, the pool has no partner, and Meteora keeps a fifth.)
 *
 * The template a token is checked against is the one its pool was created
 * with, from its DLMM Pro record (floor tick and tick spacing): a pool keeps
 * it whatever the settings say later. Where this run created the pool, the
 * record must also hold the template in Bench's DLMM Pro settings, and that
 * template must be the one its own starting market cap gives. With M0 = 100
 * SOL and tick spacing 32: floor tick -53,472, top tick 443,616, a start at
 * 100,017,488,818 lamports of market cap, fee step 15,968.
 *
 * Also here: which way the launcher's DLMM Pro launch went (one transaction,
 * two, or the second step alone), how many calls each step made of the 64 a
 * transaction may make, whether the first step left Bench's vault alone, and
 * what the launch cost Bench's payer, to the lamport.
 *
 * Pure: no chain access beyond address math, no server-only code.
 */
import {
  getAddressDecoder,
  getU64Decoder,
  type Address,
  type ReadonlyUint8Array,
} from "@solana/kit";
import {
  AMM_DLMM_PRO,
  BENCH_PROGRAM_ADDRESS,
  FILL_ORDERS_DISCRIMINATOR,
  FillPhase,
  OPEN_FILL_BOOK_DISCRIMINATOR,
  REVEAL_ORDERS_DISCRIMINATOR,
  SalePhase,
  type DlmmPool as DlmmPoolRecord,
  type DlmmPoolCreatedEvent,
  type DlmmSettings,
  type LaunchedEvent,
  type LaunchRecord,
  type TokenState,
} from "../../app/generated/bench";
import type {
  RpcMeta,
  WatchInstruction,
} from "../../app/lib/chain/transactions";
import {
  decodeDlmmPool,
  decodeDlmmPositionArray,
  decodeDlmmSwapEvent,
  decodeDlmmTickArray,
  isDlmmConfigPoolOf,
  isDlmmPartnerlessLaunchPool,
  type DlmmPool,
  type DlmmSwapEvent,
  type DlmmTick,
} from "../../app/lib/dlmm/accounts";
import {
  findDlmmLaunchPoolAddress,
  findDlmmNftAccountAddress,
  findDlmmOracleAddress,
  findDlmmPoolAddress,
  findDlmmPositionAddress,
  findDlmmReserveAddress,
  findDlmmTickArrayAddress,
} from "../../app/lib/dlmm/addresses";
import {
  dlmmConfigOf,
  dlmmSettingsReadiness,
  dlmmTemplateArguments,
  type DlmmSettingsReadiness,
} from "../../app/lib/dlmm/bench-settings";
import {
  BENCH_FEE_CLIFF_NUMERATOR,
  BENCH_FEE_EXPIRATION,
  BENCH_FEE_NUMBER_OF_PERIOD,
  BENCH_FEE_REDUCTION_FACTOR,
  decodeMarketCapScheduler,
  splitFee,
} from "../../app/lib/dlmm/fee";
import {
  dlmmOpeningSqrtPrice,
  dlmmPresaleTokens,
  dlmmRangeTemplate,
  type DlmmRangeTemplate,
} from "../../app/lib/dlmm/launch-template";
import { inspectBenchPool, slotLiquidity } from "../../app/lib/dlmm/pool";
import {
  ACTIVATION_MODE_BONDING_CURVE,
  ACTIVATION_MODE_OPEN,
  ACTIVATION_TYPE_TIMESTAMP,
  BASE_FEE_MARKET_CAP_LINEAR,
  COLLECT_FEE_ONLY_Y,
  DLMM_PRO_PROGRAM_ADDRESS,
  EXTENSION_ACTIVATION_ACCESS,
  TOKEN_FLAG_SPL_TOKEN,
} from "../../app/lib/dlmm/program";
import {
  isUsableTick,
  sqrtPriceAtTick,
  tickArrayIndexOf,
  topUsableTick,
} from "../../app/lib/dlmm/ticks";
import {
  TOKEN_2022_PROGRAM_ADDRESS,
  TOKEN_PROGRAM_ADDRESS,
  WSOL_MINT_ADDRESS,
} from "../../app/lib/launch-addresses";
import { presaleFee, TOTAL_SUPPLY } from "../../app/lib/launch-template";
import { fillOrders } from "../../app/lib/trusted-sale/fill";
import {
  check,
  dlmmInstructionKindOf,
  dlmmRunsOf,
  formatSol,
  tokenAmountOf,
  type Check,
  type DlmmInstructionKind,
} from "./dlmm-devnet";

/** An account as it was read: its owner and its data. */
export type AccountData = { owner: Address; data: Uint8Array };

/** An address of all zeroes: how DLMM Pro writes "nobody". */
const NOBODY = "11111111111111111111111111111111" as Address;
/** What the program leaves in Bench's token vault at most once the supply is in the position (lib.rs: SUPPLY_DUST). */
export const SUPPLY_DUST = 1_000n;

// ---------------------------------------------------------------- the template in Bench's settings

/** Each state of Bench's DLMM Pro settings in words, with what the admin does about it. */
const READINESS: Record<DlmmSettingsReadiness, string> = {
  ready: "ready",
  "no-settings":
    "there are no DLMM Pro settings yet: the admin sets the template first (scripts/set-dlmm-template.ts)",
  "no-template":
    "no DLMM Pro template is set: the admin sets it first (scripts/set-dlmm-template.ts)",
};

/**
 * Bench's DLMM Pro settings: the config they name, which every pool is
 * created through and which the first step refuses to go without
 * (DlmmConfigNotSet), and the template against the one their own starting
 * market cap gives at their tick spacing and order
 * (app/lib/dlmm/bench-settings.ts: dlmmTemplateArguments): what the program
 * checked when the admin set it.
 */
export function dlmmSettingsChecks(settings: DlmmSettings | null): Check[] {
  const readiness = dlmmSettingsReadiness(settings);
  const config = dlmmConfigOf(settings);
  const named = check(
    "Bench's DLMM Pro settings name the config its pools are created through",
    config !== null,
    config ?? "none: the admin sets it (scripts/set-dlmm-config.ts)"
  );
  const ready = check(
    "Bench's DLMM Pro settings hold a template",
    readiness === "ready",
    READINESS[readiness]
  );
  if (!settings || readiness !== "ready") return [named, ready];
  const { startingMarketCap } = settings;
  let made: ReturnType<typeof dlmmTemplateArguments>;
  try {
    made = dlmmTemplateArguments({
      startingMarketCap,
      tickSpacing: settings.tickSpacing,
      orderLamports: settings.orderLamports,
    });
  } catch (error) {
    return [
      named,
      ready,
      check(
        "the DLMM template in the settings is one M0 gives",
        false,
        error instanceof Error ? error.message : "no template"
      ),
    ];
  }
  const t = made.template;
  return [
    named,
    ready,
    check(
      "the DLMM template in the settings is the one M0 gives: floor tick, top tick, the floor's price",
      settings.floorTick === t.floorTick &&
        settings.topTick === t.topTick &&
        settings.floorSqrtPrice === t.floorSqrtPrice,
      `floor tick ${settings.floorTick}, top tick ${settings.topTick} at tick spacing ${settings.tickSpacing}; a token starts at ${formatSol(t.snappedStartingMarketCap)} SOL of market cap (M0 ${formatSol(startingMarketCap)} SOL)`
    ),
    check(
      "its fee step and its target follow from the floor's market cap",
      settings.feeSqrtPriceStepBps === t.feeSqrtPriceStepBps &&
        settings.targetIncreaseBps === t.targetIncreaseBps,
      `fee step ${settings.feeSqrtPriceStepBps}, target ${settings.targetIncreaseBps} bps`
    ),
    check(
      "its tick arrays, the pull's order and the pull's sale are the ones M0 gives",
      settings.floorArrayIndex === t.floorTickArrayIndex &&
        settings.topArrayIndex === t.topTickArrayIndex &&
        settings.orderSaleTokens === made.orderSaleTokens,
      `tick arrays ${settings.floorArrayIndex} and ${settings.topArrayIndex}; order ${formatSol(settings.orderLamports)} SOL, sale ${settings.orderSaleTokens} base units`
    ),
  ];
}

// ---------------------------------------------------------------- the addresses a record names

/** A token's pool, and the pool's accounts that follow from its address, the token's mint and the position NFT's mint. */
export type DlmmRecordAddresses = Pick<
  DlmmPoolRecord,
  | "pool"
  | "reserveX"
  | "reserveY"
  | "oracle"
  | "position"
  | "positionNftAccount"
  | "tickArrayLower"
  | "tickArrayUpper"
>;

/**
 * What a token's DLMM Pro record must name, with DLMM Pro's own seeds
 * (app/lib/dlmm/addresses.ts). The pool is the pool of the token and
 * wrapped SOL through the config the record names, which follows from the
 * config and the two mints; where it names none (a pool created before
 * Bench had its config), the pair's launch pool, which follows from the two
 * mints alone. The rest is worked out from the pool the record names, its
 * range and Bench's position NFT mint (`["dlmm_position_nft_mint", mint]`):
 * the reserves, the oracle, the position, the NFT's account (the token
 * state's) and the tick arrays of the floor and the top. Null for a range
 * no pool can have.
 */
export async function dlmmRecordAddressesOf(
  record: Pick<
    DlmmPoolRecord,
    "pool" | "floorTick" | "topTick" | "tickSpacing" | "config"
  >,
  mint: Address,
  tokenState: Address,
  positionNftMint: Address
): Promise<DlmmRecordAddresses | null> {
  try {
    const [pool, reserveX, reserveY, oracle, position, positionNftAccount] =
      await Promise.all([
        record.config === NOBODY
          ? findDlmmLaunchPoolAddress({ mintA: mint, mintB: WSOL_MINT_ADDRESS })
          : findDlmmPoolAddress({
              config: record.config,
              mintA: mint,
              mintB: WSOL_MINT_ADDRESS,
            }),
        findDlmmReserveAddress({ mint, pool: record.pool }),
        findDlmmReserveAddress({ mint: WSOL_MINT_ADDRESS, pool: record.pool }),
        findDlmmOracleAddress(record.pool),
        findDlmmPositionAddress(positionNftMint),
        findDlmmNftAccountAddress({
          nftMint: positionNftMint,
          owner: tokenState,
        }),
      ]);
    const [tickArrayLower, tickArrayUpper] = await Promise.all([
      findDlmmTickArrayAddress(
        record.pool,
        tickArrayIndexOf(record.floorTick, record.tickSpacing)
      ),
      findDlmmTickArrayAddress(
        record.pool,
        tickArrayIndexOf(record.topTick, record.tickSpacing)
      ),
    ]);
    return {
      pool,
      reserveX,
      reserveY,
      oracle,
      position,
      positionNftAccount,
      tickArrayLower,
      tickArrayUpper,
    };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- the read-back

/** What the script read right after a DLMM Pro launch. */
export type DlmmLaunchInput = {
  mint: Address;
  /** Bench's addresses: the token state `["token_state", owner]`, the position NFT's mint and the PDA that is its config's pool creator authority (`["dlmm_pool_creator"]`). */
  tokenState: Address;
  positionNftMint: Address;
  poolCreator: Address;
  /** The trusted sale's frozen amount, as the close left it. */
  presale: bigint;
  /**
   * What the launch bought with: the fill's total (step 15), which the
   * launch record keeps; the whole frozen amount for a launch from before
   * the fill.
   */
  buy: bigint;
  state: Pick<
    TokenState,
    "mint" | "phase" | "presaleTotal" | "depositors"
  > | null;
  launchRecord: Pick<
    LaunchRecord,
    | "mint"
    | "pool"
    | "position"
    | "amm"
    | "tokensBought"
    | "restartPending"
    | "positionNftMintBump"
    | "unpaidTickets"
  > | null;
  record: DlmmPoolRecord | null;
  /** What the record must name (`dlmmRecordAddressesOf`); null without a record. */
  derived: DlmmRecordAddresses | null;
  /** Bench's DLMM Pro settings now. */
  settings: DlmmSettings | null;
  /** Whether this run created the pool: then it was created from today's settings. */
  createdNow: boolean;
  pool: AccountData | null;
  floorTickArray: AccountData | null;
  topTickArray: AccountData | null;
  position: AccountData | null;
  positionNftAccount: AccountData | null;
  /** The token accounts' data: Bench's token vault, the pool's token reserve, the payout vault. */
  tokenVault: AccountData | null;
  reserveX: AccountData | null;
  payoutVault: AccountData | null;
  /**
   * Whether either of the launch's two helper accounts is still there:
   * `["launch_payer", mint]`, which pays DLMM Pro's rent in the first step,
   * and `["launch_wsol", mint]`, where the second step wraps the trusted
   * sale's SOL.
   */
  helpersLeft: boolean;
};

/** `account`'s data decoded, if DLMM Pro owns it and it decodes; else null. */
function dlmmDecoded<T>(
  account: AccountData | null,
  decode: (data: Uint8Array) => T
): T | null {
  if (!account || account.owner !== DLMM_PRO_PROGRAM_ADDRESS) return null;
  try {
    return decode(account.data);
  } catch {
    return null;
  }
}

/** The tick `tickId` of a tick array of `pool` with index `index`; null if the array isn't that one. */
function tickIn(
  account: AccountData | null,
  pool: Address,
  index: number,
  tickId: number
): DlmmTick | null {
  const array = dlmmDecoded(account, decodeDlmmTickArray);
  if (!array || array.pool !== pool || array.tickIndex !== index) return null;
  return array.ticks.find((tick) => tick.tickId === tickId) ?? null;
}

/** The template of the record's range; null for a record no pool can have. */
function templateOf(
  record: Pick<DlmmPoolRecord, "floorTick" | "tickSpacing"> | null
): DlmmRangeTemplate | null {
  if (!record) return null;
  try {
    return dlmmRangeTemplate(record.floorTick, record.tickSpacing);
  } catch {
    return null;
  }
}

/** The tokens (base units) a range of `liquidity` from `floor` to `top` holds at `sqrtPrice`, as DLMM Pro pays them out: rounded down. */
export function rangeTokens(
  liquidity: bigint,
  sqrtPrice: bigint,
  template: Pick<DlmmRangeTemplate, "floorSqrtPrice" | "topSqrtPrice">
): bigint {
  const price =
    sqrtPrice < template.floorSqrtPrice ? template.floorSqrtPrice : sqrtPrice;
  if (price >= template.topSqrtPrice) return 0n;
  return (
    ((liquidity << 64n) * (template.topSqrtPrice - price)) /
    (price * template.topSqrtPrice)
  );
}

/** The lamports a range of `liquidity` holds at `sqrtPrice`: `liquidity * (price - floor) / 2^64`, rounded down. */
export function rangeLamports(
  liquidity: bigint,
  sqrtPrice: bigint,
  template: Pick<DlmmRangeTemplate, "floorSqrtPrice" | "topSqrtPrice">
): bigint {
  if (sqrtPrice <= template.floorSqrtPrice) return 0n;
  const price =
    sqrtPrice < template.topSqrtPrice ? sqrtPrice : template.topSqrtPrice;
  return (liquidity * (price - template.floorSqrtPrice)) >> 64n;
}

/** Closed to everyone but the token state, swaps open from the start, everything else only at `target`, which no swap reached. */
function closedTo(
  pool: DlmmPool,
  tokenState: Address,
  target: bigint
): boolean {
  const access = pool.activation;
  if (!access || pool.extensions !== EXTENSION_ACTIVATION_ACCESS) return false;
  const [first, second] = access.activations;
  return (
    access.whitelistedSwap === NOBODY &&
    access.whitelistedAddLiquidity === tokenState &&
    access.whitelistedRemoveLiquidity === tokenState &&
    first.activationMode === ACTIVATION_MODE_OPEN &&
    first.data.every((byte) => byte === 0) &&
    second.activationMode === ACTIVATION_MODE_BONDING_CURVE &&
    access.target !== null &&
    !access.target.reached &&
    access.target.increaseBps === target
  );
}

/**
 * The read-back of a DLMM Pro launch (see the top of this file), check by
 * check, each from what it reads alone: an account that's missing fails
 * each check that reads it. The token accounts are checked only while no
 * depositor has been paid (the payout vault then still holds the sale's
 * tokens), and the price and the SOL only right after the launch: a trade
 * moves both.
 */
export function dlmmLaunchChecks(input: DlmmLaunchInput): Check[] {
  const { mint, record, derived, tokenState, presale, buy } = input;
  const template = templateOf(record);
  const pool = dlmmDecoded(input.pool, decodeDlmmPool);
  const position = dlmmDecoded(input.position, decodeDlmmPositionArray);
  const floorTick =
    record && template
      ? tickIn(
          input.floorTickArray,
          record.pool,
          template.floorTickArrayIndex,
          template.floorTick
        )
      : null;
  const topTick =
    record && template
      ? tickIn(
          input.topTickArray,
          record.pool,
          template.topTickArrayIndex,
          template.topTick
        )
      : null;
  const [first, ...others] = position?.slots ?? [];
  const liquidity = first ? slotLiquidity(first) : 0n;
  const bought = input.launchRecord?.tokensBought ?? null;
  const checks: Check[] = [];

  checks.push(
    check(
      "the token is live, the frozen amount unchanged",
      input.state !== null &&
        input.state.mint === mint &&
        input.state.phase === SalePhase.Live &&
        input.state.presaleTotal === presale,
      `${formatSol(presale)} SOL from the trusted sale`
    )
  );
  checks.push(
    check(
      "the launch record names DLMM Pro, the pool and the position of the token's DLMM record, no restart owed",
      input.launchRecord !== null &&
        record !== null &&
        input.launchRecord.mint === mint &&
        input.launchRecord.amm === AMM_DLMM_PRO &&
        input.launchRecord.pool === record.pool &&
        input.launchRecord.position === record.position &&
        input.launchRecord.positionNftMintBump === record.positionNftMintBump &&
        !input.launchRecord.restartPending
    )
  );
  checks.push(
    check(
      "the token's DLMM record names the pool's own accounts, a usable floor and the highest usable tick as its top",
      record !== null &&
        derived !== null &&
        template !== null &&
        record.mint === mint &&
        isUsableTick(record.floorTick, record.tickSpacing) &&
        record.topTick === topUsableTick(record.tickSpacing) &&
        record.floorSqrtPrice === sqrtPriceAtTick(record.floorTick) &&
        record.reserveX === derived.reserveX &&
        record.reserveY === derived.reserveY &&
        record.oracle === derived.oracle &&
        record.position === derived.position &&
        record.positionNftAccount === derived.positionNftAccount &&
        record.tickArrayLower === derived.tickArrayLower &&
        record.tickArrayUpper === derived.tickArrayUpper,
      record
        ? `floor tick ${record.floorTick}, top tick ${record.topTick}, tick spacing ${record.tickSpacing}`
        : "no record"
    )
  );
  const launchPool = record !== null && record.config === NOBODY;
  checks.push(
    check(
      launchPool
        ? "the token's pool is the launch pool of the token and wrapped SOL, at the one address the two mints give (its record names no config: a pool from before Bench's)"
        : "the token's pool is the pool of the token and wrapped SOL through the config its record names, at the one address they give",
      record !== null && derived !== null && record.pool === derived.pool,
      record && derived && record.pool !== derived.pool
        ? `the record names ${record.pool}, the pair's pool ${launchPool ? "as a launch pool" : `through ${record.config}`} is ${derived.pool}`
        : record && !launchPool
          ? `through ${record.config}`
          : ""
    )
  );
  // A pool created in this run was created from today's settings, through
  // the config they name; one created earlier keeps its own template and
  // config, whatever the settings say now.
  if (input.createdNow)
    checks.push(
      check(
        "the pool was created with the template in Bench's DLMM settings, through the config they name",
        record !== null &&
          input.settings !== null &&
          record.config === input.settings.poolConfig &&
          record.tickSpacing === input.settings.tickSpacing &&
          record.floorTick === input.settings.floorTick &&
          record.topTick === input.settings.topTick &&
          record.floorSqrtPrice === input.settings.floorSqrtPrice &&
          record.orderLamports === input.settings.orderLamports &&
          record.orderSaleTokens === input.settings.orderSaleTokens &&
          template !== null &&
          template.targetIncreaseBps === input.settings.targetIncreaseBps &&
          template.feeSqrtPriceStepBps === input.settings.feeSqrtPriceStepBps
      )
    );
  checks.push(
    check(
      "the pool pairs the token with wrapped SOL, both classic SPL tokens, in the record's reserves",
      pool !== null &&
        record !== null &&
        pool.tokenXMint === mint &&
        pool.tokenYMint === WSOL_MINT_ADDRESS &&
        pool.tokenXFlag === TOKEN_FLAG_SPL_TOKEN &&
        pool.tokenYFlag === TOKEN_FLAG_SPL_TOKEN &&
        pool.reserveX === record.reserveX &&
        pool.reserveY === record.reserveY
    )
  );
  // The pool's type is all that says what Meteora keeps of each fee: a
  // tenth in a pool through a dynamic config, a fifth in a launch pool.
  // With no partner's share, none of it goes to anyone else.
  checks.push(
    check(
      launchPool
        ? "the token state created the pool, as a launch pool with no partner"
        : "the token state created the pool, through Bench's config: its partner the program's PDA, with no share",
      pool !== null &&
        pool.creator === tokenState &&
        (launchPool
          ? isDlmmPartnerlessLaunchPool(pool)
          : isDlmmConfigPoolOf(pool, input.poolCreator)),
      pool
        ? `pool type ${pool.poolType} (1 is a pool through a dynamic config, 2 a launch pool), ${
            pool.poolPartner.partner === NOBODY
              ? "no partner"
              : pool.poolPartner.partner === input.poolCreator
                ? "the program's PDA its partner"
                : `partner ${pool.poolPartner.partner}`
          }, a partner's share of ${pool.partnerFeeBps} bps`
        : ""
    )
  );
  checks.push(
    check(
      "the pool started at the floor's price, the floor tick's own",
      pool !== null &&
        template !== null &&
        record !== null &&
        record.floorSqrtPrice === template.floorSqrtPrice &&
        pool.initSqrtPrice === template.floorSqrtPrice &&
        floorTick?.sqrtPrice === template.floorSqrtPrice,
      template ? `floor price ${template.floorSqrtPrice} (Q64.64)` : ""
    )
  );
  checks.push(
    check(
      "the pool's tick spacing is the template's",
      pool !== null &&
        template !== null &&
        pool.tickSpacing === template.tickSpacing,
      pool ? `tick spacing ${pool.tickSpacing}` : ""
    )
  );
  checks.push(
    check(
      "fees in SOL only (OnlyY), counted in seconds, no fee for volatility",
      pool !== null &&
        pool.collectFeeMode === COLLECT_FEE_ONLY_Y &&
        pool.activationType === ACTIVATION_TYPE_TIMESTAMP &&
        pool.feeConfig.dynamicFee.initialized === 0
    )
  );
  const fee =
    pool && pool.feeConfig.baseFee.baseFeeMode === BASE_FEE_MARKET_CAP_LINEAR
      ? decodeMarketCapScheduler(pool.feeConfig.baseFee.data)
      : null;
  checks.push(
    check(
      "the fee schedule is Bench's, with the template's step",
      fee !== null &&
        template !== null &&
        pool !== null &&
        pool.feeConfig.baseFee.data.subarray(26).every((byte) => byte === 0) &&
        fee.cliffFeeNumerator === BENCH_FEE_CLIFF_NUMERATOR &&
        fee.reductionFactor === BENCH_FEE_REDUCTION_FACTOR &&
        fee.numberOfPeriod === BENCH_FEE_NUMBER_OF_PERIOD &&
        fee.schedulerExpirationDuration === BENCH_FEE_EXPIRATION &&
        fee.sqrtPriceStepBps === template.feeSqrtPriceStepBps,
      fee ? `step ${fee.sqrtPriceStepBps}` : "not Bench's schedule"
    )
  );
  checks.push(
    check(
      "the pool is closed to everyone but the token state, with the template's target, not reached",
      pool !== null &&
        template !== null &&
        closedTo(pool, tokenState, template.targetIncreaseBps),
      pool?.activation?.target
        ? `target ${pool.activation.target.increaseBps} bps${pool.activation.target.reached ? ", REACHED" : ""}`
        : "no access rule"
    )
  );
  checks.push(
    check(
      "the range runs from the floor tick to the top tick, with the launch liquidity",
      template !== null &&
        floorTick !== null &&
        topTick !== null &&
        topTick.sqrtPrice === template.topSqrtPrice &&
        floorTick.liquidityGross === template.launchLiquidity &&
        floorTick.liquidityNet === template.launchLiquidity &&
        topTick.liquidityGross === template.launchLiquidity &&
        topTick.liquidityNet === -template.launchLiquidity,
      template
        ? `ticks ${template.floorTick} to ${template.topTick}, liquidity ${template.launchLiquidity}`
        : ""
    )
  );
  const read =
    record !== null
      ? inspectBenchPool({
          address: record.pool,
          mint,
          pool: input.pool,
          floorTickArray: input.floorTickArray,
          topTickArray: input.topTickArray,
          position: input.position,
        })
      : null;
  checks.push(
    check(
      "the app reads it as a Bench pool, with the position",
      read?.pool != null,
      read && read.pool === null ? read.refusal : ""
    )
  );
  const nft = input.positionNftAccount;
  const nftAmount = tokenAmountOf(nft?.data);
  checks.push(
    check(
      "the position is the pool's, under Bench's NFT mint, its NFT held by the token state",
      position !== null &&
        record !== null &&
        position.pool === record.pool &&
        position.nftMint === input.positionNftMint &&
        nft !== null &&
        nft.owner === TOKEN_2022_PROGRAM_ADDRESS &&
        nftAmount === 1n &&
        addressAt(nft.data, 0) === input.positionNftMint &&
        addressAt(nft.data, 32) === tokenState
    )
  );
  checks.push(
    check(
      "the position holds the launch liquidity from the floor to the top, none locked or vesting, no other range",
      template !== null &&
        first !== undefined &&
        first.tickLowerId === template.floorTick &&
        first.tickUpperId === template.topTick &&
        first.unlockedLiquidity === template.launchLiquidity &&
        first.permanentLockedLiquidity === 0n &&
        first.vestingLiquidity === 0n &&
        others.every((slot) => slotLiquidity(slot) === 0n)
    )
  );
  const expectedBought = template ? dlmmPresaleTokens(template, buy) : null;
  checks.push(
    check(
      "the trusted sale bought exactly what the curve gives",
      bought !== null && bought === expectedBought,
      `${bought ?? "?"} base units bought, ${expectedBought ?? "?"} expected`
    )
  );
  const opening = template ? dlmmOpeningSqrtPrice(template, buy) : null;
  checks.push(
    check(
      "the opening price is the trusted sale's",
      pool !== null && pool.sqrtPrice === opening,
      pool && pool.sqrtPrice !== opening
        ? `sqrt price ${pool.sqrtPrice}, expected ${opening}: someone may have traded already`
        : `sqrt price ${opening}`
    )
  );
  // Worked out from the curve at the pool's price, never from the pool's
  // SOL account: SOL sent there beforehand sits there, counted by nobody.
  const net = buy - presaleFee(buy);
  const held =
    pool && template
      ? rangeLamports(liquidity, pool.sqrtPrice, template)
      : null;
  checks.push(
    check(
      "the position holds the trusted sale's SOL less the pool's 1.5% fee, to the lamport's rounding",
      held !== null && net - held >= 0n && net - held <= 1n,
      held === null
        ? ""
        : `${formatSol(held)} SOL, ${net - held} lamport(s) of rounding`
    )
  );
  // The supply's liquidity is rounded down, by less than one unit of
  // liquidity's tokens at the floor, and the buy and this reading each
  // round once more: under that plus 2 base units.
  const inRange =
    pool && template ? rangeTokens(liquidity, pool.sqrtPrice, template) : null;
  const short =
    inRange !== null && bought !== null
      ? TOTAL_SUPPLY - bought - inRange
      : null;
  checks.push(
    check(
      "the position holds the supply less what the trusted sale bought, less one unit of liquidity's rounding",
      short !== null &&
        template !== null &&
        short >= 0n &&
        short * template.floorSqrtPrice * template.topSqrtPrice <
          ((template.topSqrtPrice - template.floorSqrtPrice) << 64n) +
            2n * template.floorSqrtPrice * template.topSqrtPrice,
      short === null ? "" : `${short} base units of rounding`
    )
  );
  // Only while no depositor has been paid: the payout vault then holds
  // every token the sale bought.
  const unpaid =
    input.launchRecord !== null &&
    input.state !== null &&
    input.launchRecord.unpaidTickets === input.state.depositors;
  if (unpaid) {
    const [vault, reserve, payout] = [
      tokenAmountOf(input.tokenVault?.data),
      tokenAmountOf(input.reserveX?.data),
      tokenAmountOf(input.payoutVault?.data),
    ];
    checks.push(
      check(
        "every token is accounted for: Bench's vault keeps dust, the pool's reserve and the payout vault hold the rest, the payout vault what the sale bought",
        vault !== null &&
          reserve !== null &&
          payout !== null &&
          vault + reserve + payout === TOTAL_SUPPLY &&
          payout === bought &&
          vault <= SUPPLY_DUST,
        `${vault ?? "?"} base units in Bench's vault`
      )
    );
  }
  checks.push(
    check(
      "the launch's helper accounts are gone: its payer of rent, and its wrapped-SOL account",
      !input.helpersLeft
    )
  );
  return checks;
}

/** The address at `at` in a token account's data (its mint at 0, its owner at 32); null if the data is shorter. */
function addressAt(data: Uint8Array, at: number): Address | null {
  if (data.length < at + 32) return null;
  return getAddressDecoder().decode(data.subarray(at, at + 32));
}

// ---------------------------------------------------------------- what the launch wrote of itself

/**
 * Every event DLMM Pro wrote for a swap in `pool` among the instructions
 * that ran, in order: DLMM Pro writes its events as calls to itself
 * (app/lib/dlmm/accounts.ts: decodeDlmmSwapEvent).
 */
export function dlmmSwapEventsOf(
  instructions: readonly WatchInstruction[],
  pool: Address
): DlmmSwapEvent[] {
  return instructions.flatMap((instruction) => {
    if (instruction.programAddress !== DLMM_PRO_PROGRAM_ADDRESS) return [];
    const event = decodeDlmmSwapEvent(instruction.data);
    return event && event.pool === pool ? [event] : [];
  });
}

/**
 * The launch's own events, read from the program's calls to itself
 * (dlmm-devnet.ts: dlmmRunsOf): where this run created the pool, its
 * `DlmmPoolCreated` names the record's pool, position, range and floor
 * price; `Launched` names the pool and the position, the frozen amount, the
 * tokens bought, the launch liquidity and no anchor (docs/dlmm-pro.md,
 * section 2, item 7).
 *
 * Since the fill (step 15) the launch buys with the fill's total, `buy`, and
 * its event says what it moved for the refunds: the rest of the frozen
 * amount.
 *
 * And DLMM Pro's own event of the trusted sale's buy, the one swap a launch
 * makes (`dlmmSwapEventsOf` over what landed): what the launch bought with in,
 * the tokens the launch record counts out, and the pool's fee on it split
 * as the pool splits one (app/lib/dlmm/fee.ts: splitFee): a tenth Meteora's
 * through Bench's config (a fifth in a launch pool, where the record names
 * no config), the rest the position's, nothing for a referral or a partner.
 */
export function dlmmLaunchEventChecks(input: {
  mint: Address;
  presale: bigint;
  buy: bigint;
  createdNow: boolean;
  record: DlmmPoolRecord | null;
  launchRecord: Pick<LaunchRecord, "tokensBought"> | null;
  created: DlmmPoolCreatedEvent | null;
  launched: LaunchedEvent | null;
  swaps: readonly DlmmSwapEvent[];
}): Check[] {
  const { record, created, launched } = input;
  const template = templateOf(record);
  const checks: Check[] = [];
  if (input.createdNow)
    checks.push(
      check(
        "the pool's creation wrote its event, from the program's call to itself: the record's pool, position, range and floor price",
        created !== null &&
          record !== null &&
          created.mint === input.mint &&
          created.pool === record.pool &&
          created.position === record.position &&
          created.tickSpacing === record.tickSpacing &&
          created.floorTick === record.floorTick &&
          created.topTick === record.topTick &&
          created.floorSqrtPrice === record.floorSqrtPrice,
        created ? "" : "no event"
      )
    );
  checks.push(
    check(
      "the launch wrote its event, from the program's call to itself: what it bought with and moved for the refunds, the tokens bought, the launch liquidity, no anchor",
      launched !== null &&
        record !== null &&
        template !== null &&
        launched.mint === input.mint &&
        launched.pool === record.pool &&
        launched.position === record.position &&
        launched.presaleTotal === input.buy &&
        launched.refunds === input.presale - input.buy &&
        launched.tokensBought === input.launchRecord?.tokensBought &&
        launched.liquidity === template.launchLiquidity &&
        launched.anchorLiquidity === 0n,
      launched
        ? `${launched.tokensBought} base units bought for ${formatSol(launched.presaleTotal)} SOL, ${formatSol(launched.refunds)} SOL for the refunds`
        : "no event"
    )
  );
  const fee = presaleFee(input.buy);
  const launchPool = record !== null && record.config === NOBODY;
  const shares = splitFee({
    fee,
    moved: input.buy > fee,
    referral: false,
    partnerFeeBps: 0,
    hasPartner: !launchPool,
    launchPool,
  });
  const [swap] = input.swaps;
  checks.push(
    check(
      `DLMM Pro's event of the trusted sale's buy: what the launch bought with in, the tokens bought out, and of the pool's fee ${launchPool ? "a fifth" : "a tenth"} Meteora's, nothing a referral's or a partner's`,
      input.swaps.length === 1 &&
        !swap.swapForY &&
        swap.amountIn === input.buy &&
        swap.amountLeft === 0n &&
        swap.amountOut === input.launchRecord?.tokensBought &&
        swap.feesOnInput &&
        !swap.feesOnTokenX &&
        swap.mmFee === shares.positions &&
        swap.protocolFee === shares.meteora &&
        swap.limitOrderFee === 0n &&
        swap.hostFee === 0n &&
        swap.partnerFee === 0n,
      input.swaps.length === 1
        ? `a fee of ${swap.mmFee + swap.protocolFee + swap.limitOrderFee + swap.hostFee + swap.partnerFee} lamports (${fee} expected): ${swap.protocolFee} Meteora's (${shares.meteora} expected), ${swap.mmFee} the position's, ${swap.hostFee} a referral's, ${swap.partnerFee} a partner's`
        : `${input.swaps.length} swap events of the pool`
    )
  );
  return checks;
}

// ---------------------------------------------------------------- which way it went

/** How the launcher's DLMM Pro launch went (docs/dlmm-pro.md, section 2, item 2). */
export type DlmmLaunchPath =
  /** Both steps in one transaction. */
  | "one-transaction"
  /** The pool's creation, then the launch: too many calls for one. */
  | "two-transactions"
  /** The launch alone: the pool was created earlier, by anyone. */
  | "second-step-alone";

/** The instructions of one transaction, as far as the path is told from them. */
export type TopInstruction = { programAddress: Address; data: Uint8Array };

const startsWithBytes = (data: Uint8Array, prefix: ReadonlyUint8Array) =>
  data.length >= prefix.length && prefix.every((byte, at) => data[at] === byte);

const FILL_DISCRIMINATORS = [
  OPEN_FILL_BOOK_DISCRIMINATOR,
  REVEAL_ORDERS_DISCRIMINATOR,
  FILL_ORDERS_DISCRIMINATOR,
];

/** Whether an instruction of Bench's is one of the fill's: the book's opening, a reveal, the fill (step 15). */
export function isFillInstruction(data: Uint8Array): boolean {
  return FILL_DISCRIMINATORS.some((discriminator) =>
    startsWithBytes(data, discriminator)
  );
}

/**
 * The path, from the transactions of the launch that landed without an
 * error, in the order they were sent: their own instructions of Bench's
 * program. Null for anything else (nothing landed, or something landed that
 * no path sends).
 */
export function dlmmLaunchPathOf(
  landed: readonly (readonly TopInstruction[])[],
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): DlmmLaunchPath | null {
  const kinds = landed
    .map((instructions) =>
      instructions
        .filter(
          (instruction) =>
            instruction.programAddress === programAddress &&
            !isFillInstruction(instruction.data)
        )
        .map((instruction) => dlmmInstructionKindOf(instruction.data))
        .join(",")
    )
    // A transaction of the fill's alone (the book's opening, the reveals, a
    // fill too large for the launch's transaction) is no step of it.
    .filter((kind) => kind !== "");
  const path = kinds.join(" / ");
  if (path === "create-pool,launch") return "one-transaction";
  if (path === "create-pool / launch") return "two-transactions";
  if (path === "launch") return "second-step-alone";
  return null;
}

// ---------------------------------------------------------------- the calls each step made

/**
 * A transaction may make this many calls, its own instructions and every
 * call inside them counted (the runtime's limit on a transaction's trace of
 * instructions). Both steps of a launch fit it together only while nothing
 * was sent to the addresses the launch creates.
 */
export const MAX_TRANSACTION_CALLS = 64;

/** One of a landed transaction's own instructions, with every call made inside it, however deep, in the order they ran. */
export type OwnInstruction = WatchInstruction & {
  called: readonly WatchInstruction[];
};

/**
 * A landed transaction's own instructions, each with the calls made inside
 * it. `instructions` is every instruction that ran, each of the
 * transaction's own followed by the ones called inside it
 * (app/lib/chain/transactions.ts: toWatchTransaction). `inner` is the
 * node's list of the called ones under the index of the transaction's own
 * instruction they ran in (`meta.innerInstructions`): it says where each of
 * the transaction's own begins. Null where the node gave either list not at
 * all, or the two don't add up.
 */
export function ownInstructionsOf(
  instructions: readonly WatchInstruction[] | null,
  inner: RpcMeta["innerInstructions"]
): OwnInstruction[] | null {
  if (!instructions || !inner) return null;
  const own: OwnInstruction[] = [];
  let at = 0;
  for (let index = 0; at < instructions.length; index++) {
    const called = inner
      .filter((group) => group.index === index)
      .reduce((count, group) => count + group.instructions.length, 0);
    own.push({
      ...instructions[at],
      called: instructions.slice(at + 1, at + 1 + called),
    });
    at += 1 + called;
  }
  return at === instructions.length ? own : null;
}

/** The calls one of a transaction's own instructions made, itself included. */
export const callsOf = (instruction: OwnInstruction): number =>
  1 + instruction.called.length;

/**
 * The one step of `kind` for `mint` among a launch's own instructions; null
 * where there is none, or more than one.
 */
export function dlmmStepOf(
  own: readonly OwnInstruction[],
  mint: Address,
  kind: "create-pool" | "launch",
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): OwnInstruction | null {
  const found = own.filter((instruction) =>
    dlmmRunsOf([instruction], mint, programAddress)?.some(
      (run) => run.kind === kind
    )
  );
  return found.length === 1 ? found[0] : null;
}

/** Bench's two launch steps, as the scripts' output names them. */
const STEP_NAMES: Partial<Record<DlmmInstructionKind, string>> = {
  "create-pool": "the pool's creation",
  launch: "the launch",
};

/**
 * The calls one landed transaction of a DLMM Pro launch made, in words: each
 * of its own instructions with its calls, and how many of the 64 a
 * transaction may make they are together. The program's tests pin what each
 * step makes where nothing was sent to the launch's addresses beforehand
 * (anchor/programs/bench/tests/dlmm_launch.rs: FIRST_STEP_CALLS,
 * SECOND_STEP_CALLS).
 */
export function dlmmLaunchCallsLine(
  own: readonly OwnInstruction[],
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): string {
  const parts = own.map((instruction) => {
    const ours = instruction.programAddress === programAddress;
    const kind = ours ? dlmmInstructionKindOf(instruction.data) : null;
    const name =
      (kind && STEP_NAMES[kind]) ??
      (ours && startsWithBytes(instruction.data, FILL_ORDERS_DISCRIMINATOR)
        ? "the fill"
        : "another instruction");
    return `${name} made ${callsOf(instruction)} call(s)`;
  });
  const total = own.reduce((sum, instruction) => sum + callsOf(instruction), 0);
  return `${parts.join(", ")}: ${total} of the ${MAX_TRANSACTION_CALLS} a transaction may make`;
}

// ---------------------------------------------------------------- what the first step showed DLMM Pro

/**
 * SPL Token's two instructions that move tokens from one account to
 * another, by their first byte, with the places of the source and the
 * destination among their accounts. The amount is the u64 after that byte.
 */
const TOKEN_TRANSFERS: readonly {
  tag: number;
  sourceAt: number;
  destinationAt: number;
}[] = [
  // Transfer: source, destination, authority.
  { tag: 3, sourceAt: 0, destinationAt: 1 },
  // TransferChecked: source, mint, destination, authority.
  { tag: 12, sourceAt: 0, destinationAt: 2 },
];

/** What some calls moved out of a token account and back into it, in base units. */
export type VaultMoves = { out: bigint; back: bigint };

/**
 * What `called` moved out of the token account `vault` and back into it:
 * the SPL Token transfers among them that name it as their source or their
 * destination. Null where the Token program was called with the vault among
 * its accounts for anything else: what that did to the vault isn't read
 * here.
 */
export function vaultMovesOf(
  called: readonly WatchInstruction[],
  vault: Address
): VaultMoves | null {
  const moves = { out: 0n, back: 0n };
  for (const { programAddress, accounts, data } of called) {
    if (programAddress !== TOKEN_PROGRAM_ADDRESS || !accounts.includes(vault))
      continue;
    const transfer = TOKEN_TRANSFERS.find(({ tag }) => data[0] === tag);
    if (!transfer || data.length < 9) return null;
    const amount = getU64Decoder().decode(data, 1);
    if (accounts[transfer.sourceAt] === vault) moves.out += amount;
    else if (accounts[transfer.destinationAt] === vault) moves.back += amount;
    else return null;
  }
  return moves;
}

/**
 * The first step, where this run sent it, held to what it may do with the
 * token's supply (docs/creator-withdrawal-model.md, Access guarantees 1):
 * before it Bench's vault holds every token there is, and the step moves
 * none of it. So the vault held the whole supply when the step ended, also
 * where the second step ran right behind it in the same transaction and no
 * state between the two was ever on the chain. Read from the step's own
 * calls as the node lists them (`ownInstructionsOf`, `vaultMovesOf`).
 */
export function dlmmFirstStepChecks(input: {
  /** Base units in Bench's token vault, read before the launch was sent; null if it couldn't be read. */
  vaultBefore: bigint | null;
  /** What the first step's calls moved out of that vault and back; null where they couldn't be read. */
  moves: VaultMoves | null;
}): Check[] {
  const { vaultBefore, moves } = input;
  return [
    check(
      "before the launch Bench's vault held the whole supply",
      vaultBefore === TOTAL_SUPPLY,
      `${vaultBefore ?? "?"} base units`
    ),
    check(
      "the first step moved nothing out of Bench's vault or into it: the vault held the whole supply when the step ended",
      moves !== null && moves.out === 0n && moves.back === 0n,
      moves
        ? `${moves.out} base unit(s) out, ${moves.back} back`
        : "the step's calls couldn't be read"
    ),
  ];
}

/**
 * What the first step left, read between the two steps: where the token's
 * pool was created earlier and its launch hasn't run yet. Bench's vault
 * holds the whole supply, and no token account of the launch's is there
 * yet: `["launch_wsol", mint]`, where the second step wraps the trusted
 * sale's SOL, is the second step's to create.
 */
export function dlmmBetweenStepsChecks(input: {
  /** Base units in Bench's token vault; null if it couldn't be read. */
  vaultTokens: bigint | null;
  /** Whether a token account is at `["launch_wsol", mint]`. */
  wsolLeft: boolean;
}): Check[] {
  return [
    check(
      "the first step left the whole supply in Bench's vault",
      input.vaultTokens === TOTAL_SUPPLY,
      `${input.vaultTokens ?? "?"} base units`
    ),
    check(
      "the first step left no token account behind: the second step's wrapped-SOL account isn't there yet",
      !input.wsolLeft
    ),
  ];
}

// ---------------------------------------------------------------- what it cost

/** An account's lamports before the launch and after it. */
export type Lamports = { before: bigint; after: bigint };

/**
 * What Bench's payer must have paid for a DLMM Pro launch, to the lamport,
 * and the check that it did:
 * - the fees of the launch's transactions that landed (with or without an
 *   error: a landed transaction is charged its fee either way);
 * - what each account the launch leaves gained: the record, the launch
 *   record, the payout vault and DLMM Pro's accounts. The first step's rent
 *   budget comes back inside the instruction, whatever its size;
 * - of the pool's SOL reserve only its rent: the trusted sale's wrapped SOL
 *   came from the token's SOL vault, not from the payer, and what someone
 *   sent to its address beforehand counts against its rent;
 * - less what lay at the helper accounts (`launch_payer`, which pays DLMM
 *   Pro's rent in the first step, and `launch_wsol`, where the second step
 *   wraps the trusted sale's SOL), which exist only inside the launch and
 *   give everything to the payer;
 * - the close's fill book and orders (step 15), which the payer opened for
 *   the launch: what they gained, less the refunds the launch moved into the
 *   book from the token's SOL vault.
 * Lamports someone sent beforehand to any of these addresses spare the
 * payer exactly as much (docs/dlmm-pro.md, section 2, item 2).
 */
export function dlmmLaunchCostChecks(input: {
  payer: Lamports;
  fees: bigint;
  kept: readonly Lamports[];
  helpers: readonly Lamports[];
  reserveY: Lamports & { wrappedAfter: bigint };
  fill?: { book: Lamports; orders: Lamports; refunds: bigint };
}): { checks: Check[]; spent: bigint; expected: bigint } {
  const gained = (accounts: readonly Lamports[]) =>
    accounts.reduce((sum, { before, after }) => sum + after - before, 0n);
  const reserveRent = input.reserveY.after - input.reserveY.wrappedAfter;
  const reserve =
    reserveRent -
    (input.reserveY.before < reserveRent ? input.reserveY.before : reserveRent);
  const fill = input.fill
    ? gained([input.fill.book, input.fill.orders]) - input.fill.refunds
    : 0n;
  const expected =
    input.fees + gained(input.kept) + gained(input.helpers) + reserve + fill;
  const spent = input.payer.before - input.payer.after;
  return {
    spent,
    expected,
    checks: [
      check(
        "Bench's payer paid the rent of what the launch created and the fees of its transactions, nothing else",
        spent === expected,
        `${formatSol(spent)} SOL${spent === expected ? "" : `, expected ${formatSol(expected)}`}`
      ),
    ],
  };
}

// ---------------------------------------------------------------- the fill (step 15)

/** One order of the close's book, as fill-chain.ts reads it. */
export type FillBookOrder = {
  ticket: Address;
  amount: bigint;
  level: bigint;
  fill: bigint;
  weight: bigint;
};

/**
 * The close's fill book right after the launch, before any payout closes
 * it (docs/creator-withdrawal-model.md, Closing the trusted sale):
 * - launched, with every order of the sale in it, or fewer once the
 *   reveal deadline had passed (`unrevealedAllowed`);
 * - its total what the launch bought with (the launch record's
 *   `filledTotal`), and the rest of the sale in it for the refunds: its
 *   lamports its rent and those refunds;
 * - the program's fill, order by order, the app's model of it
 *   (app/lib/trusted-sale/fill.ts) from the same orders at the token's
 *   floor price: each order's fill and its share of the tokens.
 */
export function dlmmFillChecks(input: {
  presale: bigint;
  depositors: number;
  filledTotal: bigint;
  floorSqrtPrice: bigint | null;
  book: {
    phase: FillPhase;
    capacity: number;
    count: number;
    total: bigint;
    totalWeight: bigint;
    refunds: bigint;
  } | null;
  orders: readonly FillBookOrder[] | null;
  bookLamports: bigint;
  bookRent: bigint;
  unrevealedAllowed: boolean;
}): Check[] {
  const { book, orders } = input;
  const checks: Check[] = [];
  checks.push(
    check(
      "the fill's book: launched, with every order of the sale (or what was revealed by the deadline), its total what the launch bought with, the rest of the sale in it for the refunds",
      book !== null &&
        book.phase === FillPhase.Launched &&
        book.capacity === input.depositors &&
        (book.count === book.capacity ||
          (input.unrevealedAllowed && book.count > 0)) &&
        book.total === input.filledTotal &&
        book.total > 0n &&
        book.refunds === input.presale - book.total &&
        input.bookLamports === input.bookRent + book.refunds,
      book
        ? `${book.count} of ${book.capacity} orders, ${formatSol(book.total)} SOL bought with, ${formatSol(book.refunds)} SOL for the refunds`
        : "no book"
    )
  );
  const model =
    orders && input.floorSqrtPrice !== null
      ? fillOrders(
          orders.map(({ amount, level }) => ({ amount, level })),
          input.floorSqrtPrice
        )
      : null;
  const wrong =
    model && orders
      ? orders.filter(
          (order, i) =>
            order.fill !== model.fills[i] || order.weight !== model.weights[i]
        ).length
      : -1;
  checks.push(
    check(
      "the program's fill is the app's model of it, order by order: each order's fill and its share of the tokens",
      model !== null &&
        book !== null &&
        wrong === 0 &&
        model.total === book.total &&
        model.totalWeight === book.totalWeight,
      model ? `${wrong} order(s) differ` : "nothing to compare"
    )
  );
  return checks;
}
