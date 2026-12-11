/**
 * Reads Meteora DLMM Pro's accounts at their fixed offsets: a pool, a
 * position, a tick array, a dynamic config and a swap's event. No Meteora
 * SDK (it needs web3.js v1), and no generated client (program.ts says why).
 *
 * Each account is two parts, and each part has its own source:
 * - The header, which DLMM Pro's interface file describes
 *   (anchor/idls/dlmm_pro.json): zero-copy structs, so every
 *   field sits where the fields before it end. accounts.test.ts works the
 *   offsets out from that file and holds these to them.
 * - What follows the header, which the interface file doesn't describe: a
 *   pool's access rule, a position's slots, a tick array's ticks. Their
 *   layouts are the SDK's own (dlmm-pro-sdk 0.2.0-rc.0, helpers/layouts.ts:
 *   POOL_ACTIVATION_LAYOUT, POSITION_LAYOUT, TICK_LAYOUT), and the test
 *   holds these to what the SDK's decoders read from the same bytes
 *   (sdk-parity.vectors.json).
 *
 * A field keeps the name the SDK gives it. Every decoder throws for bytes
 * that aren't the account it reads.
 *
 * Only pools without rewards are read whole: in a pool with the rewards
 * extension each tick and each position slot is longer, and no Bench pool
 * has it (pool.ts refuses one before anything else is read).
 */
import {
  getAddressDecoder,
  getI128Decoder,
  getI32Decoder,
  getU128Decoder,
  getU16Decoder,
  getU32Decoder,
  getU64Decoder,
  type Address,
  type ReadonlyUint8Array,
} from "@solana/kit";
import {
  ACTIVATION_MODE_BONDING_CURVE,
  DYNAMIC_CONFIG_DISCRIMINATOR,
  EVENT_TAG,
  EVT_SWAP_DISCRIMINATOR,
  EXTENSION_ACTIVATION_ACCESS,
  EXTENSION_LIQUIDITY_MINING,
  POOL_DISCRIMINATOR,
  POOL_TYPE_DYNAMIC,
  POOL_TYPE_LAUNCH,
  POSITION_ARRAY_DISCRIMINATOR,
  TICK_ARRAY_DISCRIMINATOR,
  hasDiscriminator,
} from "./program";

/** Sizes, each header with its 8-byte discriminator. */
export const DLMM_POOL_HEADER_SIZE = 648;
/** The rewards extension, which comes first where a pool has it: two rewards of 176 bytes. */
export const DLMM_POOL_REWARDS_SIZE = 352;
/** The access rule: three addresses and two activation slots of 16 bytes. */
export const DLMM_POOL_ACTIVATION_SIZE = 128;
export const DLMM_POSITION_ARRAY_HEADER_SIZE = 144;
export const DLMM_POSITION_SLOT_SIZE = 128;
export const DLMM_TICK_ARRAY_HEADER_SIZE = 64;
export const DLMM_TICK_SIZE = 160;
export const DLMM_DYNAMIC_CONFIG_SIZE = 88;
/** A swap's event as an instruction's data: Anchor's tag, the event's own, 155 bytes of fields. */
export const DLMM_SWAP_EVENT_SIZE = 171;

/** The fee's 31 bytes in a pool: what they mean depends on `baseFeeMode` (fee.ts). */
export const DLMM_BASE_FEE_DATA_SIZE = 31;
/** An activation slot's own bytes: what they mean depends on its mode. */
export const DLMM_ACTIVATION_DATA_SIZE = 15;

function reader(data: Uint8Array) {
  return {
    u8: (at: number) => data[at],
    u16: (at: number) => getU16Decoder().decode(data, at),
    u32: (at: number) => getU32Decoder().decode(data, at),
    i32: (at: number) => getI32Decoder().decode(data, at),
    u64: (at: number) => getU64Decoder().decode(data, at),
    u128: (at: number) => getU128Decoder().decode(data, at),
    i128: (at: number) => getI128Decoder().decode(data, at),
    key: (at: number) => getAddressDecoder().decode(data.subarray(at, at + 32)),
    bytes: (at: number, length: number) => data.slice(at, at + length),
  };
}

function checked(
  data: Uint8Array,
  discriminator: ReadonlyUint8Array,
  least: number,
  what: string
) {
  if (data.length < least || !hasDiscriminator(data, discriminator))
    throw new Error(`Not a DLMM Pro ${what} account`);
}

/** One of the two slots of a pool's access rule: a mode and its 15 bytes. */
export type DlmmActivationSlot = {
  /** 0 open, 1 until a price is reached, 2 from a time on. */
  activationMode: number;
  data: Uint8Array;
};

/**
 * A pool's access rule (the ActivationAccess extension): who may do what
 * before the pool is open to everyone. An address of all zeroes names
 * nobody.
 */
export type DlmmPoolActivation = {
  /** May swap before swaps are open. */
  whitelistedSwap: Address;
  /** May add liquidity and place orders before that is open to everyone. */
  whitelistedAddLiquidity: Address;
  /** May withdraw before that is open to everyone. */
  whitelistedRemoveLiquidity: Address;
  activations: readonly [DlmmActivationSlot, DlmmActivationSlot];
  /**
   * The first slot that waits for a price: liquidity opens to everyone
   * once a swap has taken the sqrt price to `increaseBps` basis points of
   * the pool's starting sqrt price. Null where no slot does.
   */
  target: { increaseBps: bigint; reached: boolean } | null;
};

export type DlmmPool = {
  tokenXMint: Address;
  tokenYMint: Address;
  reserveX: Address;
  reserveY: Address;
  creator: Address;
  feeConfig: {
    baseFee: {
      /** 3 is the linear market-cap schedule, Bench's (fee.ts). */
      baseFeeMode: number;
      data: Uint8Array;
    };
    /** The fee that rises with volatility, charged on top where `initialized` isn't 0. */
    dynamicFee: {
      maxVolatilityAccumulator: number;
      variableFeeControl: number;
      filterPeriod: number;
      decayPeriod: number;
      reductionFactor: number;
      minDeltaTickForSignificantSwap: number;
      initialized: number;
    };
  };
  variableFee: {
    sqrtPriceReference: bigint;
    lastSignificantSwapTimestamp: bigint;
    lastReferenceTimestamp: bigint;
    volatilityAccumulator: number;
    volatilityReference: number;
  };
  poolPartner: {
    /**
     * The config's pool creator authority; all zeroes where a pool has no
     * partner. A launch pool is created without a config.
     */
    partner: Address;
    pendingFeeX: bigint;
    pendingFeeY: bigint;
  };
  /** The liquidity active at the current price: 0 where the price is outside every range. */
  liquidity: bigint;
  /** The price the fee schedule starts from. */
  initSqrtPrice: bigint;
  /** The current price: sqrt(lamports per base unit) in Q64.64. */
  sqrtPrice: bigint;
  /**
   * The fees one unit of liquidity has earned since the pool began, in
   * token X and in token Y: counters of 128 bits scaled by 2^64, which
   * wrap around.
   */
  feeGrowthGlobalX: bigint;
  feeGrowthGlobalY: bigint;
  /**
   * Which tick arrays hold liquidity or orders: 1,024 bits, bit
   * `index + 512` for tick array `index`.
   */
  tickArrayBitmap: bigint;
  /** When the pool was created or opens, in `activationType`'s unit. */
  activationPoint: bigint;
  protocolFeeX: bigint;
  protocolFeeY: bigint;
  tickCurrentId: number;
  tickSpacing: number;
  /** Bits that switch something off: bit 0 swaps, bit 1 adding liquidity. */
  poolStatus: number;
  /** The partner's part of Meteora's cut, in basis points. */
  partnerFeeBps: number;
  /** 0 through a static config, 1 through a dynamic config, 2 a launch pool. */
  poolType: number;
  /** 0 the classic Token program, 1 Token-2022. */
  tokenXFlag: number;
  tokenYFlag: number;
  /** 0 slots, 1 seconds. */
  activationType: number;
  /** 0 the fee in the token a trade pays out, 1 always in token Y. */
  collectFeeMode: number;
  /** Bits: bit 0 rewards, bit 1 the access rule. */
  extensions: number;
  isBitmapExtensionInitialized: number;
  /** The access rule, where the pool has one. */
  activation: DlmmPoolActivation | null;
};

function decodeActivation(data: Uint8Array, at: number): DlmmPoolActivation {
  const read = reader(data);
  // Each slot: one byte of mode, then its 15 bytes.
  const slot = (start: number): DlmmActivationSlot => ({
    activationMode: read.u8(start),
    data: read.bytes(start + 1, DLMM_ACTIVATION_DATA_SIZE),
  });
  const activations = [slot(at + 96), slot(at + 112)] as const;
  // A slot that waits for a price keeps one byte for "reached", six of
  // padding, and the target as a u64 (the SDK's
  // decodePodAlignedActivationBondingCurve).
  const curve = activations.find(
    (entry) => entry.activationMode === ACTIVATION_MODE_BONDING_CURVE
  );
  return {
    whitelistedSwap: read.key(at),
    whitelistedAddLiquidity: read.key(at + 32),
    whitelistedRemoveLiquidity: read.key(at + 64),
    activations,
    target: curve
      ? {
          increaseBps: getU64Decoder().decode(curve.data, 7),
          reached: curve.data[0] === 1,
        }
      : null,
  };
}

/**
 * Decodes a DLMM Pro pool account's data: the header, and the access rule
 * where the pool has that extension. Throws if it isn't a pool, or is
 * shorter than its own `extensions` says.
 */
export function decodeDlmmPool(data: Uint8Array): DlmmPool {
  checked(data, POOL_DISCRIMINATOR, DLMM_POOL_HEADER_SIZE, "pool");
  const read = reader(data);
  // 16 u64, the lowest bits first.
  let tickArrayBitmap = 0n;
  for (let limb = 15; limb >= 0; limb--)
    tickArrayBitmap = (tickArrayBitmap << 64n) | read.u64(408 + 8 * limb);
  const extensions = read.u8(575);
  // The extensions follow the header in the order of their bits (the SDK's
  // decodePoolExtensionsFromData).
  const activationAt =
    DLMM_POOL_HEADER_SIZE +
    (extensions & EXTENSION_LIQUIDITY_MINING ? DLMM_POOL_REWARDS_SIZE : 0);
  const hasActivation = (extensions & EXTENSION_ACTIVATION_ACCESS) !== 0;
  if (
    data.length <
    activationAt + (hasActivation ? DLMM_POOL_ACTIVATION_SIZE : 0)
  )
    throw new Error("A DLMM Pro pool account without its extensions");
  return {
    tokenXMint: read.key(8),
    tokenYMint: read.key(40),
    reserveX: read.key(72),
    reserveY: read.key(104),
    creator: read.key(136),
    feeConfig: {
      baseFee: {
        baseFeeMode: read.u8(168),
        data: read.bytes(169, DLMM_BASE_FEE_DATA_SIZE),
      },
      dynamicFee: {
        maxVolatilityAccumulator: read.u32(200),
        variableFeeControl: read.u32(204),
        filterPeriod: read.u16(208),
        decayPeriod: read.u16(210),
        reductionFactor: read.u16(212),
        minDeltaTickForSignificantSwap: read.u16(214),
        initialized: read.u8(216),
      },
    },
    variableFee: {
      sqrtPriceReference: read.u128(232),
      lastSignificantSwapTimestamp: read.u64(248),
      lastReferenceTimestamp: read.u64(256),
      volatilityAccumulator: read.u32(264),
      volatilityReference: read.u32(268),
    },
    poolPartner: {
      partner: read.key(280),
      pendingFeeX: read.u64(312),
      pendingFeeY: read.u64(320),
    },
    liquidity: read.u128(328),
    initSqrtPrice: read.u128(344),
    sqrtPrice: read.u128(360),
    feeGrowthGlobalX: read.u128(376),
    feeGrowthGlobalY: read.u128(392),
    tickArrayBitmap,
    activationPoint: read.u64(536),
    protocolFeeX: read.u64(544),
    protocolFeeY: read.u64(552),
    tickCurrentId: read.i32(560),
    tickSpacing: read.u16(564),
    poolStatus: read.u16(566),
    partnerFeeBps: read.u16(568),
    poolType: read.u8(570),
    tokenXFlag: read.u8(571),
    tokenYFlag: read.u8(572),
    activationType: read.u8(573),
    collectFeeMode: read.u8(574),
    extensions,
    isBitmapExtensionInitialized: read.u8(576),
    activation: hasActivation ? decodeActivation(data, activationAt) : null,
  };
}

/** An address of all zeroes, which names nobody. */
const NOBODY = "11111111111111111111111111111111" as Address;

/**
 * Whether a pool is a launch pool with no partner: the kind Bench's program
 * created for a token before it had a config of its own on DLMM Pro (the
 * tokens launched until 2026-12-10, whose DLMM Pro record names no config),
 * by the three readings the program's check of a new pool made then. The
 * type decides Meteora's part of each fee, a fifth in a launch pool; with no
 * partner and no partner's share, none of that part goes to a partner. A
 * partner of all zeroes is how the SDK's quote, too, knows that a pool has
 * none.
 */
export function isDlmmPartnerlessLaunchPool(pool: DlmmPool): boolean {
  return (
    pool.poolType === POOL_TYPE_LAUNCH &&
    pool.poolPartner.partner === NOBODY &&
    pool.partnerFeeBps === 0
  );
}

/**
 * Whether a pool was created through a config of `poolCreator`'s with no
 * partner's share: the kind Bench's program creates for a token through
 * Bench's config, `poolCreator` being the program's PDA
 * (`["dlmm_pool_creator"]`), by the three readings its own check of a new
 * pool makes (`is_config_pool_of`). DLMM Pro names a config's pool creator
 * authority as each of its pools' partner, and the config gives it no share:
 * Meteora's part of each fee is a tenth in such a pool, none of it a
 * partner's.
 */
export function isDlmmConfigPoolOf(
  pool: DlmmPool,
  poolCreator: Address
): boolean {
  return (
    pool.poolType === POOL_TYPE_DYNAMIC &&
    pool.poolPartner.partner === poolCreator &&
    pool.partnerFeeBps === 0
  );
}

/** One range of a position: its liquidity and the fees counted for it. */
export type DlmmPositionSlot = {
  unlockedLiquidity: bigint;
  permanentLockedLiquidity: bigint;
  vestingLiquidity: bigint;
  releasedVestingLiquidity: bigint;
  /** The fee growth inside the range when the slot's fees were last counted. */
  feeGrowthCheckpointX: bigint;
  feeGrowthCheckpointY: bigint;
  /** The fees counted then and not claimed, in token X and in token Y. */
  feePendingX: bigint;
  feePendingY: bigint;
  tickLowerId: number;
  tickUpperId: number;
};

export type DlmmPositionArray = {
  pool: Address;
  nftMint: Address;
  delegatePermission: number;
  layoutVersion: number;
  vesting: {
    cliffPoint: bigint;
    periodFrequency: bigint;
    cliffUnlockBps: number;
    bpsPerPeriod: number;
    numberOfPeriod: number;
    initialize: number;
  };
  /** The position's ranges, in the order they were opened. */
  slots: DlmmPositionSlot[];
};

/**
 * Decodes a DLMM Pro position account's data (a `PositionArray`): the
 * header and every slot. Throws if it isn't one, or if what follows the
 * header isn't a whole number of slots.
 */
export function decodeDlmmPositionArray(data: Uint8Array): DlmmPositionArray {
  checked(
    data,
    POSITION_ARRAY_DISCRIMINATOR,
    DLMM_POSITION_ARRAY_HEADER_SIZE,
    "position"
  );
  const rest = data.length - DLMM_POSITION_ARRAY_HEADER_SIZE;
  if (rest % DLMM_POSITION_SLOT_SIZE !== 0)
    throw new Error("A DLMM Pro position account with part of a slot");
  const read = reader(data);
  const slots: DlmmPositionSlot[] = [];
  for (let i = 0; i < rest / DLMM_POSITION_SLOT_SIZE; i++) {
    const at = DLMM_POSITION_ARRAY_HEADER_SIZE + i * DLMM_POSITION_SLOT_SIZE;
    slots.push({
      unlockedLiquidity: read.u128(at),
      permanentLockedLiquidity: read.u128(at + 16),
      vestingLiquidity: read.u128(at + 32),
      releasedVestingLiquidity: read.u128(at + 48),
      feeGrowthCheckpointX: read.u128(at + 64),
      feeGrowthCheckpointY: read.u128(at + 80),
      feePendingX: read.u64(at + 96),
      feePendingY: read.u64(at + 104),
      tickLowerId: read.i32(at + 112),
      tickUpperId: read.i32(at + 116),
    });
  }
  return {
    pool: read.key(8),
    nftMint: read.key(40),
    delegatePermission: read.u32(72),
    layoutVersion: read.u16(76),
    vesting: {
      cliffPoint: read.u64(120),
      periodFrequency: read.u64(128),
      cliffUnlockBps: read.u16(136),
      bpsPerPeriod: read.u16(138),
      numberOfPeriod: read.u16(140),
      initialize: read.u8(142),
    },
    slots,
  };
}

/** One tick of a tick array: a usable price with liquidity beginning or ending on it, or orders waiting at it. */
export type DlmmTick = {
  /** The tick's price, as the program worked it out when the tick was first used. */
  sqrtPrice: bigint;
  /** What the active liquidity changes by when the price rises through the tick. */
  liquidityNet: bigint;
  /** All liquidity that begins or ends on the tick. */
  liquidityGross: bigint;
  /** The fee growth on the other side of the tick from the price. */
  feeGrowthOutsideX: bigint;
  feeGrowthOutsideY: bigint;
  refCount: bigint;
  tickId: number;
  /** Which side the tick's orders are on: 1 sell orders, 0 buy orders. */
  limitOrderAskSide: number;
  /** Orders waiting at the tick, and orders partly filled. */
  openOrderAmount: bigint;
  totalProcessingOrderAmount: bigint;
  processedOrderRemainingAmount: bigint;
  orderAge: bigint;
  fulfilledOrderAmountX: bigint;
  fulfilledOrderAmountY: bigint;
  limitOrderFeeAskSide: bigint;
  limitOrderFeeBidSide: bigint;
};

export type DlmmTickArray = {
  pool: Address;
  /** Which tick array of the pool this is (ticks.ts: tickArrayIndexOf). */
  tickIndex: number;
  /** The ticks in use, lowest first. */
  ticks: DlmmTick[];
};

/**
 * Decodes a DLMM Pro tick array account's data: the header and every tick
 * it holds. Throws if it isn't one, or if what follows the header isn't a
 * whole number of ticks.
 */
export function decodeDlmmTickArray(data: Uint8Array): DlmmTickArray {
  checked(
    data,
    TICK_ARRAY_DISCRIMINATOR,
    DLMM_TICK_ARRAY_HEADER_SIZE,
    "tick array"
  );
  const rest = data.length - DLMM_TICK_ARRAY_HEADER_SIZE;
  if (rest % DLMM_TICK_SIZE !== 0)
    throw new Error("A DLMM Pro tick array account with part of a tick");
  const read = reader(data);
  const ticks: DlmmTick[] = [];
  for (let i = 0; i < rest / DLMM_TICK_SIZE; i++) {
    const at = DLMM_TICK_ARRAY_HEADER_SIZE + i * DLMM_TICK_SIZE;
    ticks.push({
      sqrtPrice: read.u128(at),
      liquidityNet: read.i128(at + 16),
      liquidityGross: read.u128(at + 32),
      feeGrowthOutsideX: read.u128(at + 48),
      feeGrowthOutsideY: read.u128(at + 64),
      refCount: read.u64(at + 80),
      tickId: read.i32(at + 88),
      // Three bytes of padding, then the side.
      limitOrderAskSide: read.u8(at + 95),
      openOrderAmount: read.u64(at + 96),
      totalProcessingOrderAmount: read.u64(at + 104),
      processedOrderRemainingAmount: read.u64(at + 112),
      orderAge: read.u64(at + 120),
      fulfilledOrderAmountX: read.u64(at + 128),
      fulfilledOrderAmountY: read.u64(at + 136),
      limitOrderFeeAskSide: read.u64(at + 144),
      limitOrderFeeBidSide: read.u64(at + 152),
    });
  }
  return { pool: read.key(8), tickIndex: read.i32(40), ticks };
}

/** A config through which only one address may create pools: Bench's names the program's PDA (bench-settings.ts: dlmmConfigProblem). */
export type DlmmDynamicConfig = {
  index: bigint;
  /** The only address that may create a pool through this config. */
  poolCreatorAuthority: Address;
  permission: bigint;
  /** The part of Meteora's cut that goes to the pool's partner, in basis points. */
  partnerFeeBps: number;
};

/** Decodes a DLMM Pro dynamic config account's data. Throws if it isn't one. */
export function decodeDlmmDynamicConfig(data: Uint8Array): DlmmDynamicConfig {
  checked(
    data,
    DYNAMIC_CONFIG_DISCRIMINATOR,
    DLMM_DYNAMIC_CONFIG_SIZE,
    "dynamic config"
  );
  const read = reader(data);
  return {
    index: read.u64(8),
    poolCreatorAuthority: read.key(24),
    permission: read.u128(56),
    partnerFeeBps: read.u16(72),
  };
}

/** What DLMM Pro reports of a swap (`EvtSwap`). */
export type DlmmSwapEvent = {
  pool: Address;
  preTickId: number;
  postTickId: number;
  preSqrtPrice: bigint;
  postSqrtPrice: bigint;
  /** A sale of token X for token Y: of the token for SOL, in a Bench pool. */
  swapForY: boolean;
  /** What the pool took, and what the trader received. */
  amountIn: bigint;
  amountLeft: bigint;
  amountOut: bigint;
  transferFeeIn: bigint;
  transferFeeOut: bigint;
  /** The fee's parts: the positions', Meteora's, the orders', the referral's, the partner's. */
  mmFee: bigint;
  protocolFee: bigint;
  limitOrderFee: bigint;
  hostFee: bigint;
  partnerFee: bigint;
  feesOnInput: boolean;
  feesOnTokenX: boolean;
};

/**
 * A swap's event from the data of the instruction DLMM Pro reports it
 * with (a call to itself, inside the swap): Anchor's event tag, `EvtSwap`'s
 * own, then the fields. Null for any other data.
 */
export function decodeDlmmSwapEvent(data: Uint8Array): DlmmSwapEvent | null {
  if (
    data.length !== DLMM_SWAP_EVENT_SIZE ||
    !hasDiscriminator(data, EVENT_TAG) ||
    !hasDiscriminator(data.subarray(8), EVT_SWAP_DISCRIMINATOR)
  )
    return null;
  const read = reader(data.subarray(16));
  const flags = [read.u8(72), read.u8(153), read.u8(154)];
  // Borsh writes a bool as 0 or 1.
  if (flags.some((flag) => flag > 1)) return null;
  return {
    pool: read.key(0),
    preTickId: read.i32(32),
    postTickId: read.i32(36),
    preSqrtPrice: read.u128(40),
    postSqrtPrice: read.u128(56),
    swapForY: flags[0] === 1,
    amountIn: read.u64(73),
    amountLeft: read.u64(81),
    amountOut: read.u64(89),
    transferFeeIn: read.u64(97),
    transferFeeOut: read.u64(105),
    mmFee: read.u64(113),
    protocolFee: read.u64(121),
    limitOrderFee: read.u64(129),
    hostFee: read.u64(137),
    partnerFee: read.u64(145),
    feesOnInput: flags[1] === 1,
    feesOnTokenX: flags[2] === 1,
  };
}
