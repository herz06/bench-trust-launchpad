import "server-only";

/**
 * At most this many keys per limiter (the second review's H-03): about 300
 * bytes each, so some 15 MB for one that is full. Members' keys never come
 * near it; only a flood of new browser addresses does, and an outsider with
 * that many addresses passes every limit per address anyway.
 */
export const RATE_LIMIT_MAX_KEYS = 50_000;

/** How often, at most, the keys whose window has ended are let go. */
export const RATE_LIMIT_SWEEP_MS = 60_000;

export type RateLimiterOptions = {
  /** Default RATE_LIMIT_MAX_KEYS. */
  maxKeys?: number;
  /** Default the window, at most RATE_LIMIT_SWEEP_MS. */
  sweepEveryMs?: number;
  /** The sweep's timer, for tests. Default the runtime's. */
  setInterval?: (run: () => void, ms: number) => { unref?(): unknown };
  clearInterval?: (timer: { unref?(): unknown }) => void;
};

/**
 * The limiters' clock by default: the process's monotonic one, in
 * milliseconds (the verification round's N-09, as turnkey-throttle.ts has
 * it). The wall clock can be stepped back (NTP after a suspend, a moved
 * VM), and every window open at the step would then last as much longer:
 * a full shared window, such as everyone's X sign-ins, for everyone.
 */
export const monotonicNow = (): number => performance.now();

/** A limiter: whether `key` may go once more now (asking counts). */
export type RateLimiter = ((key: string) => boolean) & {
  /** How many keys it holds now. */
  size(): number;
  /** Lets go of every key whose window has ended (its timer does this on its own). */
  sweep(): void;
};

/**
 * A small fixed-window limiter, per server process (phase 1's pattern). The
 * pull-key relay uses it per member, since Bench pays every relayed
 * transaction's fee and rent.
 *
 * Each request costs the same however many keys it holds (the second
 * review's H-03, where a full walk of the map stalled the process):
 * - **The map is in the order its windows end:** a key whose window has
 *   ended is taken out and put back at the end. So the oldest key is always
 *   the first one, and one iterator kept over the map finds it without
 *   walking past the keys already taken out (`oldest`).
 * - **At most `maxKeys`:** a new key past them takes the place of the
 *   oldest, whose count starts again if it comes back. Only a flood of new
 *   keys does that, which no limit per key stops anyway.
 * - **Ended windows are let go on a timer,** from the front, never on a
 *   request: a minute apart at most, only while the map holds keys, and the
 *   timer is `unref`'d, so it keeps no job or test process alive.
 */
export function createRateLimiter(
  limit: number,
  windowMs: number,
  now: () => number = monotonicNow,
  options: RateLimiterOptions = {}
): RateLimiter {
  const maxKeys = options.maxKeys ?? RATE_LIMIT_MAX_KEYS;
  const sweepEveryMs =
    options.sweepEveryMs ?? Math.min(windowMs, RATE_LIMIT_SWEEP_MS);
  const startTimer = options.setInterval ?? setInterval;
  const stopTimer =
    options.clearInterval ??
    ((timer) => clearInterval(timer as ReturnType<typeof setInterval>));
  if (!Number.isInteger(maxKeys) || maxKeys < 1)
    throw new Error("maxKeys must be a whole number from 1");
  type Bucket = { count: number; resetAt: number };
  const buckets = new Map<string, Bucket>();
  let timer: { unref?(): unknown } | undefined;

  // A new iterator would walk every key taken out from the front since the
  // map last compacted itself: this one is kept, and moves past each key
  // only once. Every key it has passed is out, except `head`, the one it
  // gave last; a key put back at the end is met again there.
  let order = buckets.keys();
  let head: { key: string; bucket: Bucket } | undefined;
  /** The oldest key and its bucket, or undefined for an empty map. */
  function oldest(): { key: string; bucket: Bucket } | undefined {
    for (;;) {
      if (head !== undefined && buckets.get(head.key) === head.bucket)
        return head;
      let next = order.next();
      if (next.done) {
        // Done once it has passed every key: it never sees a key again.
        order = buckets.keys();
        next = order.next();
        if (next.done) {
          head = undefined;
          return undefined;
        }
      }
      head = { key: next.value, bucket: buckets.get(next.value)! };
    }
  }

  function sweep(): void {
    const time = now();
    // In the order the windows end: the first one still running ends it.
    for (
      let first = oldest();
      first !== undefined && first.bucket.resetAt <= time;
      first = oldest()
    )
      buckets.delete(first.key);
    if (buckets.size === 0 && timer !== undefined) {
      stopTimer(timer);
      timer = undefined;
    }
  }

  const allow = (key: string): boolean => {
    const time = now();
    const bucket = buckets.get(key);
    if (!bucket || bucket.resetAt <= time) {
      if (bucket) buckets.delete(key);
      else if (buckets.size >= maxKeys) {
        const first = oldest();
        if (first !== undefined) buckets.delete(first.key);
      }
      buckets.set(key, { count: 1, resetAt: time + windowMs });
      if (timer === undefined) {
        timer = startTimer(sweep, sweepEveryMs);
        timer.unref?.();
      }
      return true;
    }
    if (bucket.count >= limit) return false;
    bucket.count += 1;
    return true;
  };
  return Object.assign(allow, { size: () => buckets.size, sweep });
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

/**
 * At most `limit()` tasks at once, per server instance, like the limits: one
 * more isn't started, and fails with what `refuse` gives. A place is free
 * again when its task ends, however it ends, and after `holdMs` at the
 * latest, so a request nobody answers can't keep it.
 */
export function createAtOnce(options: {
  limit: () => number;
  holdMs: number;
  refuse: () => Error;
}) {
  const places = new Set<object>();
  return async function run<T>(task: () => Promise<T>): Promise<T> {
    if (places.size >= options.limit()) throw options.refuse();
    const place = {};
    places.add(place);
    const timer = setTimeout(() => places.delete(place), options.holdMs);
    timer.unref();
    try {
      return await task();
    } finally {
      clearTimeout(timer);
      places.delete(place);
    }
  };
}

/**
 * A cap on what landed refused, per key and per server instance, like the
 * limits. A relay notes each transaction of a member's that landed and that
 * the program refused, at Bench's fee, and sends that member no more once
 * there were `limit` of them within `windowMs` of the first:
 * - `note(key, id)` counts one by an id of its own (its signature), so the
 *   same transaction asked about again counts once;
 * - `pausedFor(key)` is how long the key is paused from now, in
 *   milliseconds, and 0 where it isn't.
 *
 * A key is held only from its first refusal until its window ends, with at
 * most `limit` ids, and there are at most `maxKeys` of them (the oldest goes
 * first): only transactions that each cost Bench a fee make it grow.
 */
export function createRefusalCap(
  limit: number,
  windowMs: number,
  now: () => number = monotonicNow,
  options: { maxKeys?: number } = {}
) {
  const maxKeys = options.maxKeys ?? RATE_LIMIT_MAX_KEYS;
  if (!Number.isInteger(limit) || limit < 1)
    throw new Error("limit must be a whole number from 1");
  if (!Number.isInteger(maxKeys) || maxKeys < 1)
    throw new Error("maxKeys must be a whole number from 1");
  type Window = { ids: Set<string>; endsAt: number };
  // In the order the windows end: each lasts as long, and a key whose
  // window has ended is let go before it is noted again, at the end.
  const windows = new Map<string, Window>();
  /** Lets go of every window that has ended: from the front, and the first one still running ends it. */
  function sweep(time: number): void {
    for (const [key, window] of windows) {
      if (window.endsAt > time) return;
      windows.delete(key);
    }
  }
  return {
    note(key: string, id: string): void {
      const time = now();
      sweep(time);
      const window = windows.get(key);
      if (window) {
        // At the limit nothing more is sent, so nothing more is held.
        if (window.ids.size < limit) window.ids.add(id);
        return;
      }
      if (windows.size >= maxKeys) {
        const oldest = windows.keys().next();
        if (!oldest.done) windows.delete(oldest.value);
      }
      windows.set(key, { ids: new Set([id]), endsAt: time + windowMs });
    },
    pausedFor(key: string): number {
      const window = windows.get(key);
      if (!window) return 0;
      const left = window.endsAt - now();
      if (left <= 0) {
        windows.delete(key);
        return 0;
      }
      return window.ids.size >= limit ? left : 0;
    },
    /** How many keys it holds now. */
    size: (): number => windows.size,
  };
}
export type RefusalCap = ReturnType<typeof createRefusalCap>;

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
