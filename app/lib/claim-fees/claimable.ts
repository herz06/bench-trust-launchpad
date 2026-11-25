/**
 * Bench's share of a position's claimed trading fees
 * (docs/creator-withdrawal-model.md, Fees), so the backend and a browser
 * work out the same numbers before a claim is sent. What a DLMM Pro
 * position has earned is app/lib/dlmm/claimable.ts. Integer math only.
 */

/**
 * Bench's share of `fees` lamports of claimed fees, by the program's rule:
 * half, rounded down, so the odd lamport is the owner's. Nothing if that
 * half wouldn't bring Bench's fee account, which holds `benchFeesLamports`,
 * up to `rentMinimum`: Solana refuses a payment that leaves an account
 * below its rent minimum.
 */
export function benchShare(
  fees: bigint,
  benchFeesLamports: bigint,
  rentMinimum: bigint
): bigint {
  const half = fees / 2n;
  return half > 0n && benchFeesLamports + half >= rentMinimum ? half : 0n;
}
