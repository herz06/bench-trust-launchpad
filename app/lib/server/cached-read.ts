import "server-only";

/**
 * A value that is read from somewhere slow or metered (the chain, an outside
 * API) and kept for everyone who asks, so that the reads don't grow with the
 * visitors. The market data's caches are built from it (market-runtime.ts,
 * sol-usd.ts).
 *
 * - **At most one read per `refreshMs`**, counted from when a read begins,
 *   whether it works or fails: a source that is down isn't asked again by
 *   every visitor. (`retryMs` can shorten the wait after a failure that left
 *   nothing to serve.)
 * - **One read in flight at a time.** Whoever asks meanwhile waits for that
 *   read and gets its value.
 * - **Nothing is read unless somebody asks**: no timer, nothing in the
 *   background, nothing that outlives a request.
 * - **If a read fails, the last value is served**, marked stale, while it is
 *   younger than `staleMs`; after that there is no value. A value's age
 *   counts from when its read began.
 * - **`get` never rejects.** What a failed read threw is dropped here: its
 *   text could name a URL or carry a key. A read that wants its failure
 *   noted logs a code itself before it throws.
 * - **`expire`** says that the value is out of date: the next `get` reads
 *   again, however lately it was read.
 *
 * In memory, so per server instance, like the rate limits.
 */
export type CachedRead<T> = {
  /** The value and whether it is an earlier read's (see above); null if there is none to serve. */
  get(): Promise<{ value: T; stale: boolean } | null>;
  /**
   * The next `get` reads again, whatever `refreshMs` says; a read in flight
   * began before this, so it isn't that one. For a caller who has just seen
   * something newer: whatever makes them call it again and again does away
   * with the least time between two reads, so it has to be rare.
   */
  expire(): void;
};

export function createCachedRead<T>(options: {
  read(): Promise<T>;
  /** The least time between two reads' beginnings, in milliseconds. */
  refreshMs: number;
  /** How old a value may be served after a failed read; Infinity: however old. */
  staleMs: number;
  /**
   * The least time before the next read when one has failed and there is no
   * value left to serve: a cache with nothing in it may try again sooner.
   * Default: `refreshMs`.
   */
  retryMs?: number;
  /** Default: the wall clock. */
  now?: () => number;
}): CachedRead<T> {
  const { read, refreshMs, staleMs } = options;
  const retryMs = options.retryMs ?? refreshMs;
  const now = options.now ?? Date.now;
  /** The last value read, and when its read began. */
  let last: { value: T; readAt: number } | undefined;
  /** When the last read began. */
  let attemptedAt: number | undefined;
  /** Whether the last read failed. */
  let failed = false;
  /** Whether the value was said to be out of date since the last read began. */
  let expired = false;
  let inFlight: Promise<void> | undefined;

  /** The last value, if the last read failed and it is young enough to stand in. */
  function standIn(): { value: T; stale: true } | null {
    if (!last) return null;
    const age = now() - last.readAt;
    // A value from "later" than now is of no known age.
    return age >= 0 && age < staleMs
      ? { value: last.value, stale: true }
      : null;
  }

  function due(): boolean {
    if (attemptedAt === undefined || expired) return true;
    const since = now() - attemptedAt;
    const wait = failed && !standIn() ? retryMs : refreshMs;
    // A clock that was set back mustn't keep an old value alive.
    return since >= wait || since < 0;
  }

  async function refresh(): Promise<void> {
    const startedAt = now();
    attemptedAt = startedAt;
    expired = false;
    try {
      last = { value: await read(), readAt: startedAt };
      failed = false;
    } catch {
      failed = true;
    }
  }

  return {
    async get() {
      if (!inFlight && due())
        inFlight = refresh().finally(() => {
          inFlight = undefined;
        });
      if (inFlight) await inFlight;
      if (!last) return null;
      return failed ? standIn() : { value: last.value, stale: false };
    },
    expire() {
      expired = true;
    },
  };
}
