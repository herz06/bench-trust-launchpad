/**
 * Reads the fields Bench needs from a Meteora DAMM v2 pool account and from a
 * position account, at their fixed offsets (the accounts are zero-copy
 * structs; layout from DAMM v2's IDL, cp_amm 0.2.5). No Meteora SDK: it needs
 * web3.js v1.
 *
 * The Rust tests read the same accounts through the IDL's generated types
 * (`anchor/programs/bench/tests/common/launchpad.rs`), so a layout change in
 * DAMM v2 shows up there first.
 */
import {
  getAddressDecoder,
  getU128Decoder,
  getU16Decoder,
  getU32Decoder,
  getU64Decoder,
  type Address,
} from "@solana/kit";

/** Account sizes, with the 8-byte discriminator. */
export const DAMM_POOL_SIZE = 1112;
export const DAMM_POSITION_SIZE = 408;
const POOL_DISCRIMINATOR = [241, 154, 109, 4, 17, 177, 109, 188];
const POSITION_DISCRIMINATOR = [170, 188, 143, 228, 122, 64, 247, 208];

export type DammPool = {
  /** The market-cap fee scheduler, as the pool stores it. */
  fee: {
    cliffFeeNumerator: bigint;
    baseFeeMode: number;
    numberOfPeriod: number;
    sqrtPriceStepBps: number;
    schedulerExpirationDuration: number;
    reductionFactor: bigint;
  };
  protocolFeePercent: number;
  referralFeePercent: number;
  /**
   * Whether the pool has DAMM v2's dynamic (volatility) fee, which is
   * charged on top of the schedule's. `launch` gives no Bench pool one; a
   * pool that had one would fill for less than the schedule alone says
   * (app/lib/trade/quote.ts refuses to quote it).
   */
  dynamicFee: boolean;
  /** The price the fee schedule starts from. */
  initSqrtPrice: bigint;
  tokenAMint: Address;
  tokenBMint: Address;
  tokenAVault: Address;
  tokenBVault: Address;
  liquidity: bigint;
  sqrtMinPrice: bigint;
  sqrtMaxPrice: bigint;
  /** The current price: sqrt(lamports per base unit) in Q64.64. */
  sqrtPrice: bigint;
  activationPoint: bigint;
  /** 0 slot, 1 timestamp. */
  activationType: number;
  /** 0 enabled. */
  poolStatus: number;
  /** 0 both tokens, 1 token B (SOL) only. */
  collectFeeMode: number;
  /**
   * The fees one unit of liquidity has earned since the pool began, in token A
   * and token B (SOL): 256-bit counters, scaled by 2^128. A position is owed
   * what they grew by since its checkpoint (claim-fees/claimable.ts).
   */
  feeAPerLiquidity: bigint;
  feeBPerLiquidity: bigint;
  /** Liquidity locked for good across the pool's positions. */
  permanentLockLiquidity: bigint;
  creator: Address;
};

export type DammPosition = {
  pool: Address;
  nftMint: Address;
  /** The pool's two counters when the position's fees were last counted. */
  feeAPerTokenCheckpoint: bigint;
  feeBPerTokenCheckpoint: bigint;
  /**
   * The fees in token A and token B (SOL) counted then and not claimed. What
   * the position has earned since isn't in here.
   */
  feeAPending: bigint;
  feeBPending: bigint;
  unlockedLiquidity: bigint;
  vestedLiquidity: bigint;
  permanentLockedLiquidity: bigint;
};

function checked(
  data: Uint8Array,
  size: number,
  discriminator: readonly number[],
  what: string
) {
  if (
    data.length !== size ||
    !discriminator.every((byte, i) => data[i] === byte)
  )
    throw new Error(`Not a DAMM v2 ${what} account`);
}

/** Decodes a DAMM v2 pool account's data. Throws if it isn't one. */
export function decodeDammPool(data: Uint8Array): DammPool {
  checked(data, DAMM_POOL_SIZE, POOL_DISCRIMINATOR, "pool");
  const u16 = (at: number) => getU16Decoder().decode(data, at);
  const u32 = (at: number) => getU32Decoder().decode(data, at);
  const u64 = (at: number) => getU64Decoder().decode(data, at);
  const u128 = (at: number) => getU128Decoder().decode(data, at);
  // 32 bytes, little-endian: the low 128 bits, then the high 128.
  const u256 = (at: number) => u128(at) | (u128(at + 16) << 128n);
  const key = (at: number) =>
    getAddressDecoder().decode(data.subarray(at, at + 32));
  // After the discriminator (8): pool_fees (160 bytes), whose base fee holds
  // the scheduler in its first 32 bytes.
  return {
    fee: {
      cliffFeeNumerator: u64(8),
      baseFeeMode: data[16],
      numberOfPeriod: u16(22),
      sqrtPriceStepBps: u32(24),
      schedulerExpirationDuration: u32(28),
      reductionFactor: u64(32),
    },
    protocolFeePercent: data[48],
    referralFeePercent: data[50],
    // pool_fees.dynamic_fee begins after five bytes of padding, with the
    // byte that says whether it is set up.
    dynamicFee: data[56] !== 0,
    initSqrtPrice: u128(152),
    tokenAMint: key(168),
    tokenBMint: key(200),
    tokenAVault: key(232),
    tokenBVault: key(264),
    liquidity: u128(360),
    sqrtMinPrice: u128(424),
    sqrtMaxPrice: u128(440),
    sqrtPrice: u128(456),
    activationPoint: u64(472),
    activationType: data[480],
    poolStatus: data[481],
    collectFeeMode: data[484],
    feeAPerLiquidity: u256(488),
    feeBPerLiquidity: u256(520),
    permanentLockLiquidity: u128(552),
    creator: key(648),
  };
}

/** Decodes a DAMM v2 position account's data. Throws if it isn't one. */
export function decodeDammPosition(data: Uint8Array): DammPosition {
  checked(data, DAMM_POSITION_SIZE, POSITION_DISCRIMINATOR, "position");
  const u64 = (at: number) => getU64Decoder().decode(data, at);
  const u128 = (at: number) => getU128Decoder().decode(data, at);
  // 32 bytes, little-endian: the low 128 bits, then the high 128.
  const u256 = (at: number) => u128(at) | (u128(at + 16) << 128n);
  const key = (at: number) =>
    getAddressDecoder().decode(data.subarray(at, at + 32));
  return {
    pool: key(8),
    nftMint: key(40),
    feeAPerTokenCheckpoint: u256(72),
    feeBPerTokenCheckpoint: u256(104),
    feeAPending: u64(136),
    feeBPending: u64(144),
    unlockedLiquidity: u128(152),
    vestedLiquidity: u128(168),
    permanentLockedLiquidity: u128(184),
  };
}

/**
 * The market cap, in lamports, at a pool price: `price * supply`, with the
 * price in lamports per base unit (`sqrtPrice^2 / 2^128`).
 */
export function marketCapLamports(sqrtPrice: bigint, supply: bigint): bigint {
  return (sqrtPrice * sqrtPrice * supply) >> 128n;
}
