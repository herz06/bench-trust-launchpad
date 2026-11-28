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

/**
 * One request per key at a time, per server instance, like the limits:
 * `begin` answers false while an earlier one with the same key hasn't
 * ended, and `end` releases it. The relays use it per member: transactions
 * of one member's posted at once would all pass the same simulation, and
 * all but one would land refused, each at Bench's fee. The limits bound
 * whatever gets past it.
 */
export function createInFlight() {
  const running = new Set<string>();
  return {
    begin(key: string): boolean {
      if (running.has(key)) return false;
      running.add(key);
      return true;
    },
    end(key: string): void {
      running.delete(key);
    },
  };
}

/** Relayed pull-key transactions: 10 per member per 10 minutes. */
export const allowPullKeyRelay = createRateLimiter(10, 10 * 60_000);

/** One relayed pull-key change per member at a time (pull-key-relay.ts). */
export const pullKeyRelayInFlight = createInFlight();

/**
 * Bench's approvals of a pull key (POST /api/pull-keys/approval,
 * pull-key-approval.ts): 10 per member per 10 minutes, counted apart from
 * the relay's. A member asks for one only for a first pull key or a
 * replacement, once its passkey has proved itself, so the limit only stops
 * floods of the approval key's signatures.
 */
export const allowPullKeyApproval = createRateLimiter(10, 10 * 60_000);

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

/**
 * Relayed level changes (deposits of 0 SOL, which seal an order anew):
 * 5 per member per 10 minutes, within the relay's 20 (the second review's
 * H-15). Each costs Bench a deposit's fee and gains nobody SOL, and a
 * level isn't changed in a hurry.
 */
export const allowTrustedSaleReseal = createRateLimiter(5, 10 * 60_000);

/** One relayed deposit or take-back per member at a time (trusted-sale-relay.ts). */
export const trustedSaleRelayInFlight = createInFlight();
