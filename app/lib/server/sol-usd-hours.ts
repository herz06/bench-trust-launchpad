import "server-only";
import { HOUR_SECONDS, hourOf } from "../market/hour-rates";
import type { SolUsdHour, SolUsdHoursPayload } from "../market/types";

/**
 * SOL's price in dollars by the hour: a trade's amount is shown in the
 * dollars of its own hour (decided 2026-11-18;
 * app/lib/market/hour-rates.ts). Bench keeps no record of SOL's past prices
 * of its own, so the server asks for the hours its pages show trades of,
 * and keeps them:
 *
 * - **From CoinGecko** (coingecko-hours.ts), or from Birdeye
 *   (birdeye-hours.ts) where the server's MARKET_DATA_SOURCE says so
 *   (decided 2026-12-14; Birdeye's alone until then). Either way an hour is
 *   named by its start, in unix seconds, and its price is SOL's at the
 *   hour's end: the two were 0.03% apart on average over 48 hours, and
 *   0.13% at most. Which one is asked is the server's setting, so a store
 *   keeps one source's hours only.
 * - **On every cluster.** SOL's price is the same whichever cluster the app
 *   runs on, so unlike the trends (market-trends.ts) this is fetched on
 *   devnet too. Without a key nothing is fetched, and there are no prices.
 * - **An answer never waits for the source.** `prices` reads what is kept
 *   and nothing else. Where an hour it is asked for is missing, it starts a
 *   pass behind the answer, one at a time per process, and says the answer
 *   isn't complete, so the page asks again.
 * - **An hour is asked for once it has been over for 5 minutes,** time for
 *   the source to have its price. Until then it has no price here, and the
 *   page shows a trade of the current or the previous hour at the rate it
 *   has for now.
 * - **A kept price is final:** an hour's price doesn't change once the hour
 *   is over, so it is never asked for again.
 * - **A pass** asks for the missing hours, the newest first, in spans of at
 *   most 30 days (720 hours), one request after the other. A span is built
 *   around the newest hour asked for that is still missing: back over the
 *   missing hours before it first (a page's older trades, when it loads
 *   them), then on over those after it, up to the newest hour that is over,
 *   those nobody has asked for yet as well. An hour that is kept, or was
 *   answered without a price lately, ends it either way: no request names
 *   an hour that is kept, and however the hours are asked for, a year of
 *   them takes a few dozen requests at the most, not one an hour. A pass
 *   asks for each hour once at the most.
 * - **An hour answered without a price** (none for it, none that is a price,
 *   or an answer that isn't one) has none for an hour: it isn't asked for
 *   again before, and an answer that names it is complete meanwhile.
 * - **Unless it may only be late:** CoinGecko has an hour's price some
 *   minutes after the hour's end (`lateForMs`). Until then an hour without
 *   one is asked for again every 5 minutes, and an answer that names it
 *   isn't complete, so the page goes on asking. It shows the hour's trades
 *   at the rate of now meanwhile, as it does those of the current hour.
 * - **Where the source or the way there fails** (429, a refused key, a
 *   status from 500, no answer within 10 seconds, no connection), the pass
 *   stops, and the next starts a minute later at the earliest.
 * - **A year of hours is kept,** counted back from the current hour. Older
 *   ones are dropped, never asked for, and answered without a price.
 * - **A failure is logged as a code** (`[market] sol-usd-hours: http_429`),
 *   each code once per pass; what the source or the network said about it is
 *   dropped there, since it could repeat the key.
 *
 * In memory, so per server process: market-runtime.ts keeps one on
 * `globalThis`.
 */

/** How many hours are kept: a year's, counted back from the current hour. */
export const SOL_USD_HOURS_KEPT = 365 * 24;
/** The most hours one request asks for: 30 days'. */
export const SOL_USD_HOURS_PER_REQUEST = 30 * 24;
/** How long an hour has to have been over before it is asked for. */
export const SOL_USD_HOURS_SETTLE_MS = 5 * 60_000;
/** How long an hour answered without a price counts as having none. */
export const SOL_USD_HOURS_EMPTY_MS = 60 * 60_000;
/** The same for an hour whose price may only be late (HoursSource: `lateForMs`): 5 minutes. */
export const SOL_USD_HOURS_LATE_MS = 5 * 60_000;
/** The least time from a pass that stopped on a failure to the next. */
export const SOL_USD_HOURS_RETRY_MS = 60_000;

/** Why a request brought no prices. Fixed words and a status: nothing of the request or the answer. */
export type HoursFailure =
  "timeout" | "unreachable" | `http_${number}` | "bad_answer";

/** Where SOL's hourly prices come from: coingecko-hours.ts or birdeye-hours.ts. */
export type HoursSource = {
  /**
   * SOL's price at the end of each hour from `from` to `to` (their starts,
   * in unix seconds, 720 hours at the most), by the hour's start, or why
   * there are none. An hour without a price isn't among them, and neither
   * is one that wasn't asked for.
   */
  ask(
    from: number,
    to: number
  ): Promise<ReadonlyMap<number, number> | HoursFailure>;
  /**
   * Whether a failure is the source's own or the way there's, so that the
   * next request would fail as well: a pass stops at it.
   */
  failsEveryRequest(failure: HoursFailure): boolean;
  /**
   * Until how long after an hour's end its price may only be late where the
   * source has none, in milliseconds. Left out: an hour over for
   * SOL_USD_HOURS_SETTLE_MS has its price, or none.
   */
  lateForMs?: number;
};

export type SolUsdHours = {
  /**
   * SOL's price for each of `hours` (their starts, in unix seconds) that
   * this server keeps, oldest first, and whether that is all there is to
   * be had of them for now (`complete`, see app/lib/market/types.ts).
   * Reads what is kept and nothing else, so it never waits; where an hour
   * is missing, it starts a pass behind the answer. Never throws.
   */
  prices(hours: readonly number[]): SolUsdHoursPayload;
  /**
   * How many hours are kept, with a price or as having none: never more
   * than a year's.
   */
  kept(): number;
};

/** Whether `value` names an hour: its start, in unix seconds, above 0. */
const isHour = (value: unknown): value is number =>
  typeof value === "number" &&
  Number.isSafeInteger(value) &&
  value > 0 &&
  value % HOUR_SECONDS === 0;

/** The hours of a list, each once, oldest first; what isn't an hour is left out. */
function hoursOf(list: readonly number[]): number[] {
  if (!Array.isArray(list)) return [];
  return [...new Set(list.filter(isHour))].sort((a, b) => a - b);
}

/** SOL's hourly prices for this server (see above). */
export function createSolUsdHours(options: {
  /** Null where its key isn't set: there are no prices then, and nobody is asked. */
  source: HoursSource | null;
  /** Default: the wall clock. */
  now?: () => number;
  /** Runs a pass with nobody waiting for it. Default: at once. */
  inBackground?: (pass: () => Promise<void>) => void;
}): SolUsdHours {
  if (!options.source)
    return { prices: () => ({ hours: [], complete: true }), kept: () => 0 };
  const source = options.source;
  const now = options.now ?? Date.now;
  const inBackground =
    options.inBackground ??
    ((pass: () => Promise<void>) => {
      void pass();
    });
  /** By hour: SOL's price in dollars. */
  const known = new Map<number, number>();
  /** By hour: when the source last answered it without a price (in milliseconds, as the clock gives it). */
  const empty = new Map<number, number>();
  /** Whether a pass runs. */
  let passing = false;
  /** When the last pass that stopped on a failure stopped. */
  let stoppedAt: number | undefined;
  /** The oldest hour kept as of the last time older ones were dropped. */
  let trimmedTo: number | undefined;

  /** The oldest hour kept at `at` (milliseconds): a year before the current hour. */
  const oldestKept = (at: number) =>
    hourOf(at / 1000) - SOL_USD_HOURS_KEPT * HOUR_SECONDS;
  /** The newest hour that has been over for SOL_USD_HOURS_SETTLE_MS at `at`. */
  const newestOver = (at: number) =>
    hourOf((at - SOL_USD_HOURS_SETTLE_MS) / 1000) - HOUR_SECONDS;

  /** Drops the hours older than a year, once the year has moved. */
  function trim(at: number) {
    const oldest = oldestKept(at);
    if (oldest === trimmedTo) return;
    trimmedTo = oldest;
    for (const hour of known.keys()) if (hour < oldest) known.delete(hour);
    for (const hour of empty.keys()) if (hour < oldest) empty.delete(hour);
  }

  /** Whether `hour` had ended so lately at `at` that its price may still come. */
  const mayBeLate = (hour: number, at: number) =>
    at - (hour + HOUR_SECONDS) * 1000 < (source.lateForMs ?? 0);

  /** Whether the source answered `hour` without a price lately: it isn't asked for again yet. */
  function isEmpty(hour: number, at: number): boolean {
    const answeredAt = empty.get(hour);
    if (answeredAt === undefined) return false;
    const wait = mayBeLate(hour, answeredAt)
      ? SOL_USD_HOURS_LATE_MS
      : SOL_USD_HOURS_EMPTY_MS;
    const age = at - answeredAt;
    // An answer from "later" than now is of no known age.
    return age >= 0 && age < wait;
  }

  /** Whether `hour` is to be asked for: over long enough, within the year, neither kept nor answered without a price lately. */
  const isMissing = (hour: number, at: number) =>
    !known.has(hour) &&
    hour >= oldestKept(at) &&
    hour <= newestOver(at) &&
    !isEmpty(hour, at);

  /** Keeps what the source answered for the hours `from` to `to`: the hours without a price have none for a while. */
  function keep(
    from: number,
    to: number,
    prices: ReadonlyMap<number, number>,
    answeredAt: number
  ) {
    const at = now();
    trim(at);
    const oldest = oldestKept(at);
    for (let hour = from; hour <= to; hour += HOUR_SECONDS) {
      // A kept price is final; an hour that has left the year meanwhile isn't kept.
      if (known.has(hour) || hour < oldest) continue;
      const usd = prices.get(hour);
      if (usd === undefined) empty.set(hour, answeredAt);
      else {
        known.set(hour, usd);
        empty.delete(hour);
      }
    }
  }

  /** Asks for the missing ones of `wanted`, a span at a time, the newest first, until none is left or a failure stops it. */
  async function pass(wanted: readonly number[]): Promise<void> {
    /** The hours of `wanted` asked for in this pass. */
    const asked = new Set<number>();
    /** The failures logged in this pass. */
    const logged = new Set<HoursFailure>();
    for (;;) {
      const at = now();
      let newest: number | undefined;
      for (const hour of wanted)
        if (
          !asked.has(hour) &&
          isMissing(hour, at) &&
          (newest === undefined || hour > newest)
        )
          newest = hour;
      if (newest === undefined) return;
      // Back from it over the hours missing before it, then on over those
      // after it, 30 days' in all at the most: an hour that is kept, or was
      // answered without a price lately, ends the span either way, so no
      // request names it again.
      const most = (SOL_USD_HOURS_PER_REQUEST - 1) * HOUR_SECONDS;
      let from = newest;
      let until = newest;
      while (until - from < most && isMissing(from - HOUR_SECONDS, at))
        from -= HOUR_SECONDS;
      while (until - from < most && isMissing(until + HOUR_SECONDS, at))
        until += HOUR_SECONDS;
      for (const hour of wanted)
        if (hour >= from && hour <= until) asked.add(hour);
      const answer = await source.ask(from, until);
      if (typeof answer === "string") {
        if (!logged.has(answer)) {
          logged.add(answer);
          console.error(`[market] sol-usd-hours: ${answer}`);
        }
        if (source.failsEveryRequest(answer)) {
          stoppedAt = now();
          return;
        }
      }
      // A bad answer has no price for any of its hours.
      keep(from, until, typeof answer === "string" ? new Map() : answer, at);
    }
  }

  /** Starts a pass behind the answer, if none runs and none stopped within the last minute. */
  function startPass(at: number, wanted: readonly number[]) {
    if (passing) return;
    if (stoppedAt !== undefined) {
      const since = at - stoppedAt;
      // A clock that was set back mustn't hold the passes off.
      if (since >= 0 && since < SOL_USD_HOURS_RETRY_MS) return;
    }
    passing = true;
    try {
      inBackground(async () => {
        try {
          await pass(wanted);
        } catch {
          // Nothing in a pass throws: should something all the same, it
          // counts as a failure that stopped it.
          stoppedAt = now();
          console.error("[market] sol-usd-hours: failed");
        } finally {
          passing = false;
        }
      });
    } catch {
      passing = false;
      console.error("[market] sol-usd-hours: not_started");
    }
  }

  return {
    prices(hours) {
      const at = now();
      trim(at);
      const oldest = oldestKept(at);
      const over = newestOver(at);
      const found: SolUsdHour[] = [];
      const missing: number[] = [];
      let complete = true;
      for (const hour of hoursOf(hours)) {
        const usd = known.get(hour);
        if (usd !== undefined) found.push({ at: hour, usd });
        // Older than the year: there is none to be had.
        else if (hour < oldest) continue;
        // Answered without a price lately: there is none to be had for now,
        // unless it may only have been late then.
        else if (isEmpty(hour, at)) {
          if (mayBeLate(hour, empty.get(hour)!)) complete = false;
        } else {
          // Missing, or not over long enough yet: it comes later.
          complete = false;
          if (hour <= over) missing.push(hour);
        }
      }
      if (missing.length > 0) startPass(at, missing);
      return { hours: found, complete };
    },
    kept() {
      trim(now());
      return known.size + empty.size;
    },
  };
}
