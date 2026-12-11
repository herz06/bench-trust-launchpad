/**
 * The fee a Meteora DLMM Pro pool charges under the linear market-cap
 * schedule, which is Bench's (docs/fee-schedule.md): the schedule's 31
 * bytes as a pool stores them, the fee at a price, and who gets which part
 * of a trade's fee.
 *
 * Ports of Meteora's SDK (@meteora-ag/dlmm-pro-sdk 0.2.0-rc.0), which the app
 * doesn't import because it needs web3.js v1:
 * - the bytes: base_fee/market_cap_scheduler_base_fee.ts,
 *   encodeMarketCapSchedulerBaseFeeData and its decoder;
 * - the fee at a price: the same file's getPassedPeriod, and
 *   math/base_fee_math.ts, baseFeeNumeratorByPeriod (its linear branch);
 * - the parts: math/fee_sharing_math.ts, splitFees, and quote/index.ts,
 *   getProtocolFeeSharingResult, for a pool without orders.
 * fee.test.ts holds each to what the SDK itself returned
 * (sdk-parity.vectors.json).
 *
 * Pure arithmetic on bigints. No server-only code: it runs in a browser.
 */
import {
  HOST_FEE_BPS,
  MAX_BASIS_POINT,
  MM_LAUNCH_POOL_PROTOCOL_FEE_BPS,
  MM_PROTOCOL_FEE_BPS,
} from "./program";

/** The schedule's bytes in a pool and in the instruction that creates one. */
export const SCHEDULER_DATA_SIZE = 31;

const U16_MAX = 0xffff;
const U32_MAX = 0xffff_ffff;
const U64_MAX = (1n << 64n) - 1n;

/**
 * A market-cap fee schedule: the fee is `cliffFeeNumerator` at or below the
 * pool's starting price and falls by `reductionFactor` for every
 * `sqrtPriceStepBps` basis points the sqrt price has risen above it,
 * `numberOfPeriod` times at most.
 */
export type MarketCapScheduler = {
  /** Fees are parts in 10^9 (program.ts: FEE_DENOMINATOR). */
  cliffFeeNumerator: bigint;
  reductionFactor: bigint;
  sqrtPriceStepBps: number;
  /**
   * How long the schedule runs from the pool's creation, in the pool's
   * time unit: after that the pool charges the last step's fee for good.
   */
  schedulerExpirationDuration: number;
  numberOfPeriod: number;
};

/**
 * Bench's schedule but for its step, which follows from the price a pool
 * starts at (launch-template.ts): 1.5% falling by 0.06% in each of 19
 * steps to 0.36%, for as long as a u32 of seconds lasts.
 */
export const BENCH_FEE_CLIFF_NUMERATOR = 15_000_000n;
export const BENCH_FEE_REDUCTION_FACTOR = 600_000n;
export const BENCH_FEE_NUMBER_OF_PERIOD = 19;
export const BENCH_FEE_EXPIRATION = U32_MAX;

function assertWhole(value: number, most: number, what: string): void {
  if (!Number.isInteger(value) || value < 0 || value > most)
    throw new RangeError(`${what} is a whole number of at most ${most}`);
}

/**
 * The schedule as the 31 bytes DLMM Pro keeps: the cliff fee and the
 * reduction as u64, the step and the duration as u32, the number of steps
 * as a u16, all little-endian, then five bytes of zero.
 */
export function encodeMarketCapScheduler(
  scheduler: MarketCapScheduler
): Uint8Array {
  for (const [value, what] of [
    [scheduler.cliffFeeNumerator, "The cliff fee"],
    [scheduler.reductionFactor, "The reduction"],
  ] as const)
    if (value < 0n || value > U64_MAX) throw new RangeError(`${what} is a u64`);
  assertWhole(scheduler.sqrtPriceStepBps, U32_MAX, "The step");
  assertWhole(scheduler.schedulerExpirationDuration, U32_MAX, "The duration");
  assertWhole(scheduler.numberOfPeriod, U16_MAX, "The number of steps");
  const data = new Uint8Array(SCHEDULER_DATA_SIZE);
  const view = new DataView(data.buffer);
  view.setBigUint64(0, scheduler.cliffFeeNumerator, true);
  view.setBigUint64(8, scheduler.reductionFactor, true);
  view.setUint32(16, scheduler.sqrtPriceStepBps, true);
  view.setUint32(20, scheduler.schedulerExpirationDuration, true);
  view.setUint16(24, scheduler.numberOfPeriod, true);
  return data;
}

/**
 * The schedule in a pool's 31 fee bytes. They are a schedule only in a
 * pool whose `baseFeeMode` says so; the five bytes of padding aren't
 * looked at.
 */
export function decodeMarketCapScheduler(data: Uint8Array): MarketCapScheduler {
  if (data.length !== SCHEDULER_DATA_SIZE)
    throw new RangeError(`A fee schedule is ${SCHEDULER_DATA_SIZE} bytes`);
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return {
    cliffFeeNumerator: view.getBigUint64(0, true),
    reductionFactor: view.getBigUint64(8, true),
    sqrtPriceStepBps: view.getUint32(16, true),
    schedulerExpirationDuration: view.getUint32(20, true),
    numberOfPeriod: view.getUint16(24, true),
  };
}

/**
 * How many of the schedule's steps have passed at a price: the whole basis
 * points the sqrt price has risen above the start, in whole steps, both
 * rounded down, and no more than the schedule has.
 *
 * With a `clock`, as the program counts: all of them before the pool's
 * creation and once the schedule has run out. Both times are in the
 * pool's own unit, seconds for a Bench pool.
 */
export function schedulerPeriod(
  scheduler: MarketCapScheduler,
  initSqrtPrice: bigint,
  sqrtPrice: bigint,
  clock?: { activationPoint: bigint; currentPoint: bigint }
): number {
  if (
    clock &&
    (clock.currentPoint >
      clock.activationPoint + BigInt(scheduler.schedulerExpirationDuration) ||
      clock.currentPoint < clock.activationPoint)
  )
    return scheduler.numberOfPeriod;
  if (sqrtPrice <= initSqrtPrice) return 0;
  if (scheduler.sqrtPriceStepBps <= 0 || initSqrtPrice <= 0n)
    throw new RangeError("Not a fee schedule: it has no step or no start");
  const risenBps =
    ((sqrtPrice - initSqrtPrice) * MAX_BASIS_POINT) / initSqrtPrice;
  const passed = risenBps / BigInt(scheduler.sqrtPriceStepBps);
  return passed > BigInt(scheduler.numberOfPeriod)
    ? scheduler.numberOfPeriod
    : Number(passed);
}

/**
 * The fee the schedule charges at a price, over FEE_DENOMINATOR: the cliff
 * fee less one reduction for every step passed.
 *
 * Without a `clock` it is the fee of a schedule that hasn't run out. A
 * Bench pool's never does: it runs 2^32 - 1 seconds from the pool's
 * creation, about 136 years.
 *
 * Throws for a schedule that would fall below nothing.
 */
export function schedulerFeeNumerator(
  scheduler: MarketCapScheduler,
  initSqrtPrice: bigint,
  sqrtPrice: bigint,
  clock?: { activationPoint: bigint; currentPoint: bigint }
): bigint {
  const period = schedulerPeriod(scheduler, initSqrtPrice, sqrtPrice, clock);
  const fee =
    scheduler.cliffFeeNumerator - scheduler.reductionFactor * BigInt(period);
  if (fee < 0n) throw new RangeError("Not a fee schedule: it falls below 0");
  return fee;
}

/** A trade's fee by who gets it, in lamports for a Bench pool. */
export type FeeShares = {
  /** The pool's positions: for a Bench pool, the program's one position. */
  positions: bigint;
  /** Meteora. */
  meteora: bigint;
  /** The referral account the trade named. */
  referral: bigint;
  /** The pool's partner, where Meteora gives it a share. */
  partner: bigint;
};

/**
 * Who gets which part of a trade's fee, in a pool without orders:
 * - Meteora's cut is 10% of the fee, rounded down (20% in a launch pool),
 *   and the positions get the rest. Of a trade that moved nothing, because
 *   the fee was all it paid, Meteora gets the whole fee.
 * - A trade that names a referral account sends it 20% of Meteora's cut,
 *   rounded down.
 * - The pool's partner gets `partnerFeeBps` of what is then left of
 *   Meteora's cut, rounded down.
 * None of it changes what the trader pays or receives.
 */
export function splitFee(input: {
  /** The whole fee of the trade. */
  fee: bigint;
  /** Whether the trade moved anything: a buy's amount after the fee, or a sale's proceeds, isn't 0. */
  moved: boolean;
  /** Whether the trade names a referral account. */
  referral: boolean;
  /** The pool's `partnerFeeBps`, and whether it has a partner at all. */
  partnerFeeBps: number;
  hasPartner: boolean;
  /** A launch pool (`poolType` 2). */
  launchPool?: boolean;
}): FeeShares {
  const { fee } = input;
  if (fee < 0n) throw new RangeError("A fee can't be negative");
  const cutBps = input.launchPool
    ? MM_LAUNCH_POOL_PROTOCOL_FEE_BPS
    : MM_PROTOCOL_FEE_BPS;
  const cut = input.moved ? (fee * cutBps) / MAX_BASIS_POINT : fee;
  const referral = input.referral ? (cut * HOST_FEE_BPS) / MAX_BASIS_POINT : 0n;
  const afterReferral = cut - referral;
  const partner =
    input.hasPartner && input.partnerFeeBps > 0
      ? (afterReferral * BigInt(input.partnerFeeBps)) / MAX_BASIS_POINT
      : 0n;
  return {
    positions: fee - cut,
    meteora: afterReferral - partner,
    referral,
    partner,
  };
}
