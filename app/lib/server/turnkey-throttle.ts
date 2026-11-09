import "server-only";

/**
 * Keeps Bench's own Turnkey calls under the plan's request rate, for jobs
 * that make many in a row (the go-live job's checks). Turnkey's limit is per
 * plan and shared by the parent organization and every sub-organization:
 * 1 request per second on the free and pay-as-you-go plans, 3 on Pro
 * (docs.turnkey.com/reference/rate-limits). Members' sign-ins draw on the same
 * budget, so the job stays at or below it.
 *
 * Calls through the returned client start at least 1/requestsPerSecond
 * apart, in the order they were made. A call Turnkey refuses for the rate
 * limit (HTTP 429 with no Retry-After header) pauses every call for
 * `backoffMs` and is then retried, up to `maxRetries` times. Turnkey's docs
 * suggest shorter, growing delays; a batch job can afford the minute its
 * message asks for, and it keeps the shared budget free for sign-ins.
 */

export type TurnkeyThrottleOptions = {
  /** Default 1, the free and pay-as-you-go plans' rate. */
  requestsPerSecond?: number;
  /** Retries of a call refused for the rate limit. Default 3. */
  maxRetries?: number;
  /** The pause after a refusal. Default 60 s, as Turnkey's message asks. */
  backoffMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
};

const RESOURCE_EXHAUSTED = 8; // the gRPC status in a rate-limited answer's body

/**
 * Turnkey's rate-limit messages (docs.turnkey.com/reference/rate-limits, read
 * 2026-11-09): queries answer "Resource exhausted; please wait a minute and
 * try again."; the plan's and an endpoint's limits "Too many requests ...";
 * activities sent while limited "... has been rate limited ..."
 * (docs.turnkey.com/api-reference/overview/errors).
 */
const RATE_LIMIT_MESSAGE =
  /resource exhausted|too many requests|has been rate limited/i;
/** Also a 429, but the monthly signing quota: waiting a minute won't help. */
const QUOTA_MESSAGE = /allotted quota/i;

/**
 * Whether Turnkey refused a call for the rate limit. The SDK doesn't keep the
 * HTTP status of an answer with a JSON body (TurnkeyRequestError has the
 * body's code and message), so this reads the code and message, plus the
 * "429 Too Many Requests" the SDK throws for a body that isn't JSON.
 */
export function isTurnkeyRateLimited(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { code, message } = error as { code?: unknown; message?: unknown };
  const text = typeof message === "string" ? message : "";
  if (QUOTA_MESSAGE.test(text)) return false;
  return (
    code === RESOURCE_EXHAUSTED ||
    /^429\b/.test(text) ||
    RATE_LIMIT_MESSAGE.test(text)
  );
}

const realSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * The client with every call spaced to the rate and retried after a
 * rate-limit refusal. Other properties and errors pass through unchanged.
 */
export function createTurnkeyThrottle<T extends object>(
  client: T,
  {
    requestsPerSecond = 1,
    maxRetries = 3,
    backoffMs = 60_000,
    sleep = realSleep,
    now = Date.now,
  }: TurnkeyThrottleOptions = {}
): T {
  if (!Number.isFinite(requestsPerSecond) || requestsPerSecond <= 0)
    throw new Error("requestsPerSecond must be a positive number");
  if (!Number.isInteger(maxRetries) || maxRetries < 0)
    throw new Error("maxRetries must be a whole number");
  const interval = 1000 / requestsPerSecond;
  let nextAt = 0;
  let pausedUntil = 0;

  /** Waits for this call's turn; a pause set meanwhile moves the turn back. */
  async function turn() {
    for (;;) {
      const at = Math.max(nextAt, pausedUntil, now());
      nextAt = at + interval;
      const wait = at - now();
      if (wait > 0) await sleep(wait);
      if (now() >= pausedUntil) return;
    }
  }

  async function call<R>(run: () => Promise<R>): Promise<R> {
    for (let attempt = 0; ; attempt++) {
      await turn();
      try {
        return await run();
      } catch (error) {
        if (!isTurnkeyRateLimited(error) || attempt >= maxRetries) throw error;
        pausedUntil = Math.max(pausedUntil, now() + backoffMs);
      }
    }
  }

  return new Proxy(client, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) =>
        call(() => Promise.resolve(value.apply(target, args)));
    },
  });
}
