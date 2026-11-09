import "server-only";

/**
 * A small fixed-window limiter, per server instance (phase 1's pattern). The
 * pull-key relay uses it per member, since Bench pays every relayed
 * transaction's fee and rent.
 */
export function createRateLimiter(
  limit: number,
  windowMs: number,
  now: () => number = Date.now
) {
  const buckets = new Map<string, { count: number; resetAt: number }>();
  return function allow(key: string): boolean {
    const time = now();
    const bucket = buckets.get(key);
    if (!bucket || bucket.resetAt <= time) {
      if (buckets.size > 10_000) {
        for (const [k, b] of buckets) if (b.resetAt <= time) buckets.delete(k);
      }
      buckets.set(key, { count: 1, resetAt: time + windowMs });
      return true;
    }
    if (bucket.count >= limit) return false;
    bucket.count += 1;
    return true;
  };
}

/** Relayed pull-key transactions: 10 per member per 10 minutes. */
export const allowPullKeyRelay = createRateLimiter(10, 10 * 60_000);

/**
 * Trusted-sale approvals (a deposit prepared with Bench's signature): 20 per
 * member per 10 minutes. Depositing, taking it back and depositing again is
 * allowed at once (no cooldown), so the limit only stops floods.
 */
export const allowTrustedSaleApproval = createRateLimiter(20, 10 * 60_000);

/**
 * Relayed trusted-sale transactions (deposits and withdrawals), whose fees
 * and ticket rent Bench pays: 20 per member per 10 minutes.
 */
export const allowTrustedSaleRelay = createRateLimiter(20, 10 * 60_000);
