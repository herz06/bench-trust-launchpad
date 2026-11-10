/**
 * What a claim of a position's trading fees would bring, and Bench's share of
 * it (docs/creator-withdrawal-model.md, Fees). Pure functions over the pool
 * and the position as ../damm-pool.ts decodes them, so the backend and a
 * browser work out the same numbers before a claim is sent. Integer math
 * only.
 */
import type { DammPool, DammPosition } from "../damm-pool";

const U64_MAX = (1n << 64n) - 1n;

/**
 * The fees a position hasn't claimed: `tokens` in the token's base units
 * (token A) and `lamports` in SOL (token B). Bench's pools take fees in SOL
 * only, so `tokens` stays 0 there.
 *
 * A position's pending fees stop at its checkpoint. On top comes what its
 * liquidity has earned since: the growth of the pool's counter times the
 * position's liquidity, vested and locked included, divided by 2^128 and
 * rounded down. This is Meteora's SDK's `getUnClaimLpFee` (cp-amm-sdk 1.5.1):
 * like it, the growth wraps around at 2^256 and each amount stops at the
 * largest u64.
 */
export function unclaimedFees(
  pool: DammPool,
  position: DammPosition
): { tokens: bigint; lamports: bigint } {
  const liquidity =
    position.unlockedLiquidity +
    position.vestedLiquidity +
    position.permanentLockedLiquidity;
  const capped = (amount: bigint) => (amount > U64_MAX ? U64_MAX : amount);
  const unclaimed = (counter: bigint, checkpoint: bigint, pending: bigint) => {
    const growth = BigInt.asUintN(256, counter - checkpoint);
    const earned = capped((liquidity * growth) >> 128n);
    return capped(pending + earned);
  };
  return {
    tokens: unclaimed(
      pool.feeAPerLiquidity,
      position.feeAPerTokenCheckpoint,
      position.feeAPending
    ),
    lamports: unclaimed(
      pool.feeBPerLiquidity,
      position.feeBPerTokenCheckpoint,
      position.feeBPending
    ),
  };
}

/**
 * Bench's share of `fees` lamports of claimed fees, by the program's rule
 * (`withdraw_all`): half, rounded down, so the odd lamport is the owner's.
 * Nothing if that half wouldn't bring Bench's fee account, which holds
 * `benchFeesLamports`, up to `rentMinimum`: Solana refuses a payment that
 * leaves an account below its rent minimum.
 */
export function benchShare(
  fees: bigint,
  benchFeesLamports: bigint,
  rentMinimum: bigint
): bigint {
  const half = fees / 2n;
  return half > 0n && benchFeesLamports + half >= rentMinimum ? half : 0n;
}
