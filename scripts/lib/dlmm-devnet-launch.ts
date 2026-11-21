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
 * The template a token is checked against is the one its pool was created
 * with, from its DLMM Pro record (floor tick and tick spacing): a pool keeps
 * it whatever the settings say later. Where this run created the pool, the
 * record must also hold the template in Bench's DLMM Pro settings, and that
 * template must be the one today's starting market cap gives. With M0 = 100
 * SOL and tick spacing 32: floor tick -53,472, top tick 443,616, a start at
 * 100,017,488,818 lamports of market cap, fee step 15,968.
 *
 * Also here: which way the launcher's DLMM Pro launch went (one transaction,
 * two, or the second step alone), and what it cost Bench's payer, to the
 * lamport.
 *
 * Pure: no chain access beyond address math, no server-only code.
 */
import { getAddressDecoder, type Address } from "@solana/kit";
import {
  AMM_DLMM_PRO,
  BENCH_PROGRAM_ADDRESS,
  SalePhase,
  type DlmmPool as DlmmPoolRecord,
  type DlmmPoolCreatedEvent,
  type DlmmSettings,
  type LaunchedEvent,
  type LaunchRecord,
  type TokenState,
} from "../../app/generated/bench";
import {
  decodeDlmmPool,
  decodeDlmmPositionArray,
  decodeDlmmTickArray,
  type DlmmPool,
  type DlmmTick,
} from "../../app/lib/dlmm/accounts";
import {
  findDlmmNftAccountAddress,
  findDlmmOracleAddress,
  findDlmmPositionAddress,
  findDlmmReserveAddress,
  findDlmmTickArrayAddress,
} from "../../app/lib/dlmm/addresses";
import {
  dlmmSettingsReadiness,
  dlmmTemplateArguments,
} from "../../app/lib/dlmm/bench-settings";
import {
  BENCH_FEE_CLIFF_NUMERATOR,
  BENCH_FEE_EXPIRATION,
  BENCH_FEE_NUMBER_OF_PERIOD,
  BENCH_FEE_REDUCTION_FACTOR,
  decodeMarketCapScheduler,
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
  POOL_TYPE_DYNAMIC,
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
  WSOL_MINT_ADDRESS,
} from "../../app/lib/launch-addresses";
import { presaleFee, TOTAL_SUPPLY } from "../../app/lib/launch-template";
import {
  check,
  dlmmInstructionKindOf,
  formatSol,
  tokenAmountOf,
  type Check,
} from "./dlmm-devnet";

/** An account as it was read: its owner and its data. */
export type AccountData = { owner: Address; data: Uint8Array };

/** An address of all zeroes: how DLMM Pro writes "nobody". */
const NOBODY = "11111111111111111111111111111111" as Address;
/** What the program leaves in Bench's token vault at most once the supply is in the position (launch.rs: SUPPLY_DUST). */
export const SUPPLY_DUST = 1_000n;

// ---------------------------------------------------------------- the template in Bench's settings

/**
 * Bench's DLMM Pro settings against the template today's starting market
 * cap `startingMarketCap` (the global settings' M0) gives at the settings'
 * tick spacing and order (app/lib/dlmm/bench-settings.ts:
 * dlmmTemplateArguments): what the program checked when the admin set it.
 */
export function dlmmSettingsChecks(
  settings: DlmmSettings | null,
  startingMarketCap: bigint
): Check[] {
  const readiness = dlmmSettingsReadiness(settings, startingMarketCap);
  const ready = check(
    "Bench's DLMM Pro settings are ready for today's starting market cap",
    readiness === "ready",
    readiness
  );
  if (!settings || readiness !== "ready") return [ready];
  let made: ReturnType<typeof dlmmTemplateArguments>;
  try {
    made = dlmmTemplateArguments({
      startingMarketCap,
      tickSpacing: settings.tickSpacing,
      orderLamports: settings.orderLamports,
    });
  } catch (error) {
    return [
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

/** The accounts of a pool that follow from its address, the token's mint and the position NFT's mint. */
export type DlmmRecordAddresses = Pick<
  DlmmPoolRecord,
  | "reserveX"
  | "reserveY"
  | "oracle"
  | "position"
  | "positionNftAccount"
  | "tickArrayLower"
  | "tickArrayUpper"
>;

/**
 * What a token's DLMM Pro record must name, worked out from its pool, its
 * range and Bench's position NFT mint (`["dlmm_position_nft_mint", mint]`)
 * with DLMM Pro's own seeds (app/lib/dlmm/addresses.ts): the reserves, the
 * oracle, the position, the NFT's account (the token state's) and the tick
 * arrays of the floor and the top. Null for a range no pool can have.
 */
export async function dlmmRecordAddressesOf(
  record: Pick<
    DlmmPoolRecord,
    "pool" | "floorTick" | "topTick" | "tickSpacing"
  >,
  mint: Address,
  tokenState: Address,
  positionNftMint: Address
): Promise<DlmmRecordAddresses | null> {
  try {
    const [reserveX, reserveY, oracle, position, positionNftAccount] =
      await Promise.all([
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
  /** Bench's addresses: the token state `["token_state", owner]`, the position NFT's mint, and the config's pool creator `["dlmm_pool_creator"]`. */
  tokenState: Address;
  positionNftMint: Address;
  poolCreator: Address;
  /** The trusted sale's frozen amount, as the close left it. */
  presale: bigint;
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
  /** Whether either of the launch's two helper accounts (`["launch_payer", mint]`, `["launch_wsol", mint]`) is still there. */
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
  const { mint, record, derived, tokenState, presale } = input;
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
  // A pool created in this run was created from today's settings; one
  // created earlier keeps its own template, whatever the settings say now.
  if (input.createdNow)
    checks.push(
      check(
        "the pool was created with the template in Bench's DLMM settings",
        record !== null &&
          input.settings !== null &&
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
  checks.push(
    check(
      "the token state created the pool, through Bench's config",
      pool !== null &&
        pool.creator === tokenState &&
        pool.poolPartner.partner === input.poolCreator &&
        pool.poolType === POOL_TYPE_DYNAMIC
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
  const expectedBought = template ? dlmmPresaleTokens(template, presale) : null;
  checks.push(
    check(
      "the trusted sale bought exactly what the curve gives",
      bought !== null && bought === expectedBought,
      `${bought ?? "?"} base units bought, ${expectedBought ?? "?"} expected`
    )
  );
  const opening = template ? dlmmOpeningSqrtPrice(template, presale) : null;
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
  const net = presale - presaleFee(presale);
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
    check("the launch's helper accounts are gone", !input.helpersLeft)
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
 * The launch's own events, read from the program's calls to itself
 * (dlmm-devnet.ts: dlmmRunsOf): where this run created the pool, its
 * `DlmmPoolCreated` names the record's pool, position, range and floor
 * price; `Launched` names the pool and the position, the frozen amount, the
 * tokens bought, the launch liquidity and no anchor (docs/dlmm-pro.md,
 * section 2, item 7).
 */
export function dlmmLaunchEventChecks(input: {
  mint: Address;
  presale: bigint;
  createdNow: boolean;
  record: DlmmPoolRecord | null;
  launchRecord: Pick<LaunchRecord, "tokensBought"> | null;
  created: DlmmPoolCreatedEvent | null;
  launched: LaunchedEvent | null;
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
      "the launch wrote its event, from the program's call to itself: the frozen amount, the tokens bought, the launch liquidity, no anchor",
      launched !== null &&
        record !== null &&
        template !== null &&
        launched.mint === input.mint &&
        launched.pool === record.pool &&
        launched.position === record.position &&
        launched.presaleTotal === input.presale &&
        launched.tokensBought === input.launchRecord?.tokensBought &&
        launched.liquidity === template.launchLiquidity &&
        launched.anchorLiquidity === 0n,
      launched
        ? `${launched.tokensBought} base units bought for ${formatSol(launched.presaleTotal)} SOL`
        : "no event"
    )
  );
  return checks;
}

// ---------------------------------------------------------------- which way it went, and what it cost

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
  const kinds = landed.map((instructions) =>
    instructions
      .filter((instruction) => instruction.programAddress === programAddress)
      .map((instruction) => dlmmInstructionKindOf(instruction.data))
      .join(",")
  );
  const path = kinds.join(" / ");
  if (path === "create-pool,launch") return "one-transaction";
  if (path === "create-pool / launch") return "two-transactions";
  if (path === "launch") return "second-step-alone";
  return null;
}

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
 * - less what lay at the two helper accounts, which exist only inside the
 *   launch and give everything to the payer.
 * Lamports someone sent beforehand to any of these addresses spare the
 * payer exactly as much (docs/dlmm-pro.md, section 2, item 2).
 */
export function dlmmLaunchCostChecks(input: {
  payer: Lamports;
  fees: bigint;
  kept: readonly Lamports[];
  helpers: readonly Lamports[];
  reserveY: Lamports & { wrappedAfter: bigint };
}): { checks: Check[]; spent: bigint; expected: bigint } {
  const gained = (accounts: readonly Lamports[]) =>
    accounts.reduce((sum, { before, after }) => sum + after - before, 0n);
  const reserveRent = input.reserveY.after - input.reserveY.wrappedAfter;
  const reserve =
    reserveRent -
    (input.reserveY.before < reserveRent ? input.reserveY.before : reserveRent);
  const expected =
    input.fees + gained(input.kept) + gained(input.helpers) + reserve;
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
