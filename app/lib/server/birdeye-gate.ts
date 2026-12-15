import "server-only";

/**
 * The one way to Birdeye's API in this server process: every request to it
 * waits its turn here, which means SOL's past hours' (birdeye-hours.ts)
 * where MARKET_DATA_SOURCE is `birdeye`, and none anywhere else (since
 * 2026-12-14). The SOL/USD rate (sol-usd.ts) and the live tokens' trends
 * (market-trends.ts) waited here too until they went to CoinGecko on
 * 2026-12-02. market-runtime.ts keeps one on `globalThis` and gives it to
 * every source of Birdeye's, so that however the server loads its routes,
 * Birdeye is asked no faster than this.
 *
 * - **One request at a time,** in the order they came: the next starts once
 *   the one before has ended, answered or failed.
 * - **At least 1.1 seconds between two starts.** Birdeye's free plan answers
 *   one request a second and refuses the next with 429 (seen 2026-11-14);
 *   the tenth of a second is room for the two clocks.
 * - **Nothing jams it.** A request that fails, rejects or throws ends its
 *   turn as one that worked does, and its caller gets the failure as it
 *   was. One that never ends holds the turn for 15 seconds at the most:
 *   every request to Birdeye gives up after 10 of its own.
 * - **It knows nothing of the requests:** no URL, no key, no answer. It only
 *   runs them, and logs nothing.
 *
 * In memory, so per server process, like the rate limits.
 */

/** The least time between the starts of two requests to Birdeye. */
export const BIRDEYE_SPACING_MS = 1_100;
/** The longest one request holds its turn: past this the next goes ahead, whether it has ended or not. */
export const BIRDEYE_TURN_MS = 15_000;

export type BirdeyeGate = {
  /**
   * Runs `request` once its turn has come, and gives back what it resolves
   * to, or what it rejects or throws with, as it is.
   */
  run<T>(request: () => Promise<T>): Promise<T>;
};

/** Calls `fire` once `ms` have passed; what it returns stops that. Tests pass their own. */
export type GateTimer = (ms: number, fire: () => void) => () => void;

const realTimer: GateTimer = (ms, fire) => {
  const timer = setTimeout(fire, ms);
  return () => clearTimeout(timer);
};

export function createBirdeyeGate(
  options: {
    /** Default: BIRDEYE_SPACING_MS. */
    spacingMs?: number;
    /** Default: BIRDEYE_TURN_MS. */
    turnMs?: number;
    /** Default: the real timers. */
    timer?: GateTimer;
  } = {}
): BirdeyeGate {
  const spacingMs = options.spacingMs ?? BIRDEYE_SPACING_MS;
  const turnMs = options.turnMs ?? BIRDEYE_TURN_MS;
  const timer = options.timer ?? realTimer;
  /**
   * Resolves when the next request may start. It never rejects: nothing a
   * request does can stop the ones behind it.
   */
  let free: Promise<void> = Promise.resolve();
  return {
    run<T>(request: () => Promise<T>): Promise<T> {
      const turn = free;
      let handOn!: () => void;
      free = new Promise<void>((resolve) => {
        handOn = resolve;
      });
      return turn.then(() => {
        // The next turn comes once this request has ended and the spacing
        // has passed, whichever is later.
        let spaced = false;
        let ended = false;
        let stopWaiting = () => {};
        const next = () => {
          if (spaced && ended) handOn();
        };
        const end = () => {
          if (ended) return;
          ended = true;
          stopWaiting();
          next();
        };
        timer(spacingMs, () => {
          spaced = true;
          next();
        });
        stopWaiting = timer(turnMs, end);
        let ran: Promise<T>;
        try {
          ran = Promise.resolve(request());
        } catch (error) {
          ran = Promise.reject(error);
        }
        ran.then(end, end);
        return ran;
      });
    },
  };
}
