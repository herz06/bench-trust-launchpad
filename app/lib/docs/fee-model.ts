/**
 * The fee model the Docs page draws (UI round 6, 2026-11-23; the user: a
 * static graphic, each step's percentage inside it, and who gets what). The
 * numbers are DLMM Pro's: docs/fee-schedule.md, section 6. Since 2026-11-24
 * Bench uses no dedicated config there (the user: "change the fee to 20% for
 * meteora, we dont use the custom config. 40% each for the token owner and
 * bench"), so a pool is a launch pool, where Meteora takes 20%.
 *
 * - **The schedule:** 1.50% from the start, 19 steps of 0.06% down to 0.36%.
 *   Step k starts where the square root of the price has grown by k steps
 *   of `STEP_SQRT_PRICE_BPS`: at the start market cap × (1 + k × step)², so
 *   the steps are equal in the square root of the market cap. After a pull
 *   the price is back at the start, and so is the fee.
 * - **The split:** Meteora takes 20% of each fee (a launch pool's cut); the
 *   position's 80% is the owner's and Bench's, half each: 40% of the fee to
 *   each (through a config of Bench's it would have been 10% and 45% each).
 *
 * Display only: what a trade pays is the pool's (app/lib/dlmm/*).
 */

/** DLMM Pro's start: the grid price nearest 100 SOL of market cap at tick spacing 32, in SOL. */
export const START_MARKET_CAP_SOL = 100.017;
/** The scheduler's step, in basis points of the square root of the price (fee-schedule.md, section 6). */
export const STEP_SQRT_PRICE_BPS = 15_968;
/** The fee from the start, in basis points: 1.50%. */
export const START_FEE_BPS = 150;
/** Each step lowers it by this much: 0.06%. */
export const FEE_STEP_BPS = 6;
/** How many steps follow the start: the 19th is the floor, 0.36%. */
export const STEPS = 19;

export type FeeStep = {
  /** 0 for the start, 19 for the floor. */
  step: number;
  /** The market cap where this step starts, in SOL. */
  fromMarketCapSol: number;
  /** The fee from there on, in basis points (150 is 1.50%). */
  feeBps: number;
};

/** The 20 steps, from the start to the floor. */
export function feeSteps(): FeeStep[] {
  const step = STEP_SQRT_PRICE_BPS / 10_000;
  return Array.from({ length: STEPS + 1 }, (_, k) => ({
    step: k,
    fromMarketCapSol: START_MARKET_CAP_SOL * (1 + k * step) ** 2,
    feeBps: START_FEE_BPS - k * FEE_STEP_BPS,
  }));
}

/** Who gets what of each fee, in this order on the page. */
export const FEE_SPLIT = [
  { key: "meteora", who: "Meteora", share: 0.2 },
  { key: "owner", who: "Token owner", share: 0.4 },
  { key: "bench", who: "Bench", share: 0.4 },
] as const;

/** A fee in basis points as a percentage: "1.50%", "0.36%". */
export function feeLabel(bps: number): string {
  return `${(bps / 100).toFixed(2)}%`;
}

/**
 * A part of a fee as a share of the trade: "0.15%", "0.675%", "0.036%",
 * "0.162%" (as fee-schedule.md writes them: no trailing zeros, at least two
 * decimals).
 */
export function shareOfTradeLabel(feeBps: number, share: number): string {
  // In ten-thousandths of a percent, whole: no floating-point leftovers.
  let text = (Math.round(feeBps * share * 100) / 10_000).toFixed(4);
  while (text.endsWith("0") && text.split(".")[1].length > 2)
    text = text.slice(0, -1);
  return `${text}%`;
}

/** A market cap in SOL, short: "100", "674", "1.8K", "98.2K". */
export function marketCapLabel(sol: number): string {
  if (sol < 1_000) return Math.round(sol).toLocaleString("en-US");
  return `${(sol / 1_000).toFixed(1)}K`;
}
