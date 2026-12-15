import "server-only";
import { isAddress } from "@solana/kit";
import {
  askCoinGecko,
  COINGECKO_ONCHAIN_URL,
  type CoinGeckoFailure,
} from "./coingecko";

/**
 * Whether GeckoTerminal has a new token's first candle, so that the token's
 * page opens GeckoTerminal's chart once there is something to draw, and not
 * before (decided 2026-12-14; docs/docs-index.md, step 61). It knows a new
 * DLMM Pro pool about 10 seconds after it was opened, and has its first
 * candle 5 to 22 seconds after its first trade, which a launch on Bench
 * makes as it opens the pool. Asked too early, its chart page is a 404 that
 * a browser may keep for a minute. Until then the page says that the chart
 * is on its way.
 *
 * - **The request:** `GET /onchain/networks/solana/pools/<pool>/ohlcv/
 *   minute?limit=1`, a credit of CoinGecko's plan each. A pool GeckoTerminal
 *   doesn't know yet is a 404, and one without a trade yet an empty list:
 *   neither has a candle.
 * - **Only for a token launched within the last 10 minutes.** Every older
 *   one has its chart at once, and so has a new one after 10 minutes,
 *   whatever GeckoTerminal said: a chart that comes up empty then is
 *   GeckoTerminal's to show. Without a key the chart is shown at once too.
 * - **While CoinGecko can't be asked** (a refused key, 429, no answer, or
 *   one that isn't an answer), the clock decides: the chart is shown from a
 *   minute after the launch on. GeckoTerminal's chart page needs no key, and
 *   has a new pool's first candle by then.
 * - **An answer never waits for it.** `ready` says what is known, and asks
 *   behind the answer: every 10 seconds at the most (GeckoTerminal's answers
 *   are kept that long on their way), one request of a pool at a time,
 *   however many people look at its page.
 * - **A chart once there stays there:** the pool isn't asked about again.
 * - **The key goes into the request's header and nowhere else.** A failure
 *   is logged as a code (`[market] first-candle: http_429`), each code once
 *   per pool; a 404 is the answer for a pool that isn't known yet, and isn't
 *   logged.
 *
 * In memory, so per server process: market-runtime.ts keeps one on
 * `globalThis`.
 */

/** How long after its launch a token's first candle is waited for: 10 minutes. */
export const FIRST_CANDLE_WAIT_MS = 10 * 60_000;
/** How long it is waited for while CoinGecko can't be asked: a minute. */
export const FIRST_CANDLE_UNASKED_WAIT_MS = 60_000;
/** The least time between two requests for one pool: 10 seconds. */
export const FIRST_CANDLE_REFRESH_MS = 10_000;

/** The request for a pool's newest one-minute candle. */
export const firstCandleUrl = (pool: string) =>
  `${COINGECKO_ONCHAIN_URL}/networks/solana/pools/${encodeURIComponent(pool)}/ohlcv/minute?aggregate=1&limit=1&currency=usd`;

export type FirstCandles = {
  /**
   * Whether the chart of the token in `pool`, launched at `launchedAt` (unix
   * seconds), is there to be shown (see above). Never waits and never
   * throws.
   */
  ready(pool: string, launchedAt: number): boolean;
};

/** What is kept of a pool whose token launched within the last 10 minutes. Times in milliseconds. */
type Watched = {
  launchedAt: number;
  /** Whether its chart is there to be shown. */
  there: boolean;
  /** When it was last asked about. */
  askedAt?: number;
  /** Whether a request for it is out. */
  asking: boolean;
  /** Whether the last one failed: it said nothing of the pool. */
  failed: boolean;
  /** The failures logged for it. */
  logged: Set<string>;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether a good answer to it, `{ data: { attributes: { ohlcv_list: [[time, …], …] } } }`, has a candle. */
export function hasCandle(body: unknown): boolean | "bad_answer" {
  if (
    !isRecord(body) ||
    !isRecord(body.data) ||
    !isRecord(body.data.attributes) ||
    !Array.isArray(body.data.attributes.ohlcv_list)
  )
    return "bad_answer";
  return body.data.attributes.ohlcv_list.some(Array.isArray);
}

/**
 * The new pools' first candles for this server (see above). `apiKey` is
 * CoinGecko's (COINGECKO_API_KEY).
 */
export function createFirstCandles(options: {
  apiKey: string;
  /** Default: the global `fetch`. */
  fetchImpl?: typeof fetch;
  /** Default: the wall clock. */
  now?: () => number;
  /** Runs a request with nobody waiting for it. Default: at once. */
  inBackground?: (request: () => Promise<void>) => void;
}): FirstCandles {
  const { apiKey } = options;
  if (!apiKey) return { ready: () => true };
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  const inBackground =
    options.inBackground ??
    ((request: () => Promise<void>) => {
      void request();
    });
  /** By pool. */
  const watched = new Map<string, Watched>();

  /** Whether a launch is recent enough for its first candle to be waited for. */
  const isWaitedFor = (launchedAt: number, at: number) =>
    // The chain's clock and this server's are a little apart: a launch may
    // look later than now. One from far "later" is of no known age.
    Math.abs(at - launchedAt) < FIRST_CANDLE_WAIT_MS;

  /** Notes a request that failed. */
  function fail(
    one: Watched,
    code: CoinGeckoFailure | "failed" | "not_started"
  ) {
    one.failed = true;
    if (one.logged.has(code)) return;
    one.logged.add(code);
    console.error(`[market] first-candle: ${code}`);
  }

  /** Asks about `pool` behind the answer, unless a request is out or the last began less than 10 seconds ago. */
  function ask(pool: string, one: Watched, at: number) {
    if (one.asking) return;
    const since = one.askedAt === undefined ? Infinity : at - one.askedAt;
    // A clock that was set back mustn't hold the requests off.
    if (since >= 0 && since < FIRST_CANDLE_REFRESH_MS) return;
    one.askedAt = at;
    one.asking = true;
    try {
      inBackground(async () => {
        try {
          const answer = await askCoinGecko(
            firstCandleUrl(pool),
            apiKey,
            fetchImpl
          );
          // A 404 is an answer: GeckoTerminal doesn't know the pool yet.
          const found =
            typeof answer !== "string"
              ? hasCandle(answer.body)
              : answer === "http_404"
                ? false
                : answer;
          if (typeof found === "string") return fail(one, found);
          one.failed = false;
          one.there = found;
        } catch {
          // Nothing here throws: should something all the same, it is a
          // request that failed.
          fail(one, "failed");
        } finally {
          one.asking = false;
        }
      });
    } catch {
      one.asking = false;
      fail(one, "not_started");
    }
  }

  return {
    ready(pool, launchedAt) {
      const at = now();
      for (const [known, one] of watched)
        if (!isWaitedFor(one.launchedAt, at)) watched.delete(known);
      const launched = launchedAt * 1000;
      // What isn't an address is never asked about.
      if (!isWaitedFor(launched, at) || !isAddress(pool)) return true;
      let one = watched.get(pool);
      if (!one) {
        one = {
          launchedAt: launched,
          there: false,
          asking: false,
          failed: false,
          logged: new Set(),
        };
        watched.set(pool, one);
      }
      if (one.failed && at - launched >= FIRST_CANDLE_UNASKED_WAIT_MS)
        one.there = true;
      if (!one.there) ask(pool, one, at);
      return one.there;
    },
  };
}
