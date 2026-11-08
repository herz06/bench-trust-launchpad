import BN from "bn.js";
import DecimalBase from "decimal.js";
import {
  BaseFee,
  BaseFeeMode,
  MAX_SQRT_PRICE,
  PoolFeesParams,
  encodeFeeMarketCapSchedulerParams,
} from "@meteora-ag/cp-amm-sdk";

/** Private high-precision Decimal; Decimal.set would also change the SDK's instance. */
export const Decimal = DecimalBase.clone({ precision: 60 });
export type Decimal = DecimalBase;

export const TOKEN_DECIMALS = 6;
export const SOL_DECIMALS = 9;
export const U32_MAX = 4_294_967_295;
export const U64_MAX = (1n << 64n) - 1n;
export const Q64 = 1n << 64n;

/** docs/creator-withdrawal-model.md, Template: sqrt_min_price for M0 = 50 SOL [VERIFY]. */
export const DOC_SQRT_MIN_PRICE = 900_108_944_359_803_676n;

/** docs/fee-schedule.md, Parameters. */
export const DOC_FEE = {
  baseFeeMode: BaseFeeMode.FeeMarketCapSchedulerLinear,
  startingFeeBps: 150,
  endingFeeBps: 36,
  cliffFeeNumerator: 15_000_000,
  numberOfPeriod: 19,
  reductionFactor: 600_000,
  sqrtPriceStepBps: 22_803,
  /** Market cap (SOL) where the floor fee starts, used in the step formula. */
  finalMarketCapSol: 98_240,
  m0Sol: 50,
} as const;

/** docs/fee-schedule.md, Resulting tiers (M0 = 50 SOL): market cap from which each tier applies. */
export const DOC_TIERS: {
  tier: number;
  fromMarketCapSol: number;
  feePct: number;
}[] = [
  [0, 50, 1.5],
  [1, 538, 1.44],
  [2, 1546, 1.38],
  [3, 3074, 1.32],
  [4, 5122, 1.26],
  [5, 7690, 1.2],
  [6, 10778, 1.14],
  [7, 14386, 1.08],
  [8, 18513, 1.02],
  [9, 23161, 0.96],
  [10, 28329, 0.9],
  [11, 34017, 0.84],
  [12, 40225, 0.78],
  [13, 46952, 0.72],
  [14, 54200, 0.66],
  [15, 61968, 0.6],
  [16, 70256, 0.54],
  [17, 79063, 0.48],
  [18, 88391, 0.42],
  [19, 98238, 0.36],
].map(([tier, fromMarketCapSol, feePct]) => ({
  tier,
  fromMarketCapSol,
  feePct,
}));

export interface Template {
  name: "real" | "scaled" | "tiny";
  supplyTokens: number;
  m0Sol: number;
  /** Total supply in base units (6 decimals). */
  supply: bigint;
  m0Lamports: bigint;
  /** Exact floor(sqrt(price) * 2^64), price in lamports per base unit. */
  sqrtMinPrice: bigint;
  sqrtMaxPrice: bigint;
}

/**
 * real: the template (21M tokens, M0 = 50 SOL).
 * scaled: 1/100 of the supply at the same start price (M0 = 0.5 SOL). Same
 * sqrt prices and fee params; tiers are price ratios, so they behave the same.
 * tiny: 1/1000 (M0 = 0.05 SOL), to cross several fee tiers with little SOL.
 */
export function templateFor(name: Template["name"]): Template {
  const supplyTokens = { real: 21_000_000, scaled: 210_000, tiny: 21_000 }[
    name
  ];
  const m0Sol = { real: 50, scaled: 0.5, tiny: 0.05 }[name];
  const supply = BigInt(supplyTokens) * 10n ** BigInt(TOKEN_DECIMALS);
  const m0Lamports = BigInt(Math.round(m0Sol * 1e9));
  return {
    name,
    supplyTokens,
    m0Sol,
    supply,
    m0Lamports,
    sqrtMinPrice: exactSqrtPriceQ64(m0Lamports, supply),
    sqrtMaxPrice: big(MAX_SQRT_PRICE),
  };
}

/** floor(sqrt(numerator / denominator) * 2^64) with integer math only. */
export function exactSqrtPriceQ64(
  numerator: bigint,
  denominator: bigint
): bigint {
  // floor(sqrt(floor(x))) == floor(sqrt(x)) for x >= 0.
  return isqrt((numerator << 128n) / denominator);
}

/** Integer square root (floor), Newton's method from above. */
export function isqrt(n: bigint): bigint {
  if (n < 0n) throw new Error("isqrt of a negative number");
  if (n < 2n) return n;
  let x0 = 1n << (BigInt(n.toString(2).length) / 2n + 1n);
  let x1 = (x0 + n / x0) >> 1n;
  while (x1 < x0) {
    x0 = x1;
    x1 = (x0 + n / x0) >> 1n;
  }
  return x0;
}

/** The doc's fee parameters encoded exactly (27-byte Borsh struct). */
export function docBaseFee(schedulerExpirationDuration: number): BaseFee {
  return {
    data: Array.from(
      encodeFeeMarketCapSchedulerParams(
        new BN(DOC_FEE.cliffFeeNumerator),
        DOC_FEE.numberOfPeriod,
        DOC_FEE.sqrtPriceStepBps,
        schedulerExpirationDuration,
        new BN(DOC_FEE.reductionFactor),
        DOC_FEE.baseFeeMode
      )
    ),
  };
}

/** Pool fee params: market-cap scheduler, no dynamic fee, no compounding. */
export function poolFeesFor(baseFee: BaseFee): PoolFeesParams {
  return { baseFee, compoundingFeeBps: 0, padding: 0, dynamicFee: null };
}

/** Tokens bought with `net` lamports (after fee) from the start: supply * S / (M0 + S). */
export function curveTokensOut(t: Template, net: bigint): bigint {
  return (t.supply * net) / (t.m0Lamports + net);
}

/** sqrt price after `net` lamports from the start: sqrt(P_min) * (1 + S / M0). */
export function curveSqrtPrice(t: Template, net: bigint): bigint {
  return (t.sqrtMinPrice * (t.m0Lamports + net)) / t.m0Lamports;
}

/** Market cap in SOL at a Q64 sqrt price: price (lamports per base unit) * supply. */
export function marketCapSol(t: Template, sqrtPriceQ64: bigint): Decimal {
  const sqrt = new Decimal(sqrtPriceQ64.toString()).div(Q64.toString());
  return sqrt.pow(2).mul(t.supply.toString()).div(1e9);
}

/** Market cap from the doc's first-cycle formula: M0 * (1 + S / M0)^2. */
export function curveMarketCapSol(t: Template, net: bigint): Decimal {
  const ratio = new Decimal(net.toString()).div(t.m0Lamports.toString()).add(1);
  return ratio.pow(2).mul(t.m0Sol);
}

export function relErr(
  actual: bigint | Decimal,
  expected: bigint | Decimal
): number {
  const a = new Decimal(actual.toString());
  const e = new Decimal(expected.toString());
  if (e.isZero()) return a.isZero() ? 0 : Infinity;
  return a.sub(e).abs().div(e.abs()).toNumber();
}

export const big = (x: BN | number | string): bigint => BigInt(x.toString());
export const bn = (x: bigint | number): BN => new BN(x.toString());

export function fmtSol(lamports: bigint | number | BN): string {
  return `${new Decimal(lamports.toString()).div(1e9).toDecimalPlaces(9).toString()} SOL`;
}

export function fmtTokens(baseUnits: bigint | number | BN): string {
  return `${new Decimal(baseUnits.toString()).div(1e6).toDecimalPlaces(6).toString()} tokens`;
}

// ---- Concentrated-liquidity amounts (Q64 liquidity and sqrt prices, integer math)

/** Token A held by liquidity L between sqrt price sP and the top of the range. */
export function amountAForLiquidity(
  L: bigint,
  sP: bigint,
  sMax: bigint
): bigint {
  return (L * (sMax - sP)) / (sP * sMax);
}

/** SOL (token B) held by liquidity L between the bottom of the range and sqrt price sP. */
export function amountBForLiquidity(
  L: bigint,
  sMin: bigint,
  sP: bigint
): bigint {
  return (L * (sP - sMin)) >> 128n;
}

/** Token A that must be sold into liquidity L to move the price from sP down to sMin. */
export function tokensToReachMin(L: bigint, sMin: bigint, sP: bigint): bigint {
  return (L * (sP - sMin)) / (sMin * sP);
}

/** Anchor = launch liquidity / 10,000 (1e-4), chosen 2026-11-08 from 03-anchor-lock. */
export const ANCHOR_DIVISOR = 10_000n;
