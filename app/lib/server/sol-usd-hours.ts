import "server-only";
import { HOUR_SECONDS, hourOf } from "../market/hour-rates";
import type { SolUsdHour, SolUsdHoursPayload } from "../market/types";
import type { BirdeyeGate } from "./birdeye-gate";
import { SOL_USD_MAX, SOL_USD_MIN } from "./sol-usd";

/**
 * SOL's price in dollars by the hour, from Birdeye's API: a trade's amount
 * is shown in the dollars of its own hour (decided 2026-11-18;
 * app/lib/market/hour-rates.ts). Bench keeps no record of SOL's past
 * prices of its own, so the server asks Birdeye for the hours its pages
 * show trades of, and keeps them:
 *
 * - **The request:** `GET /defi/history_price?address=<wrapped SOL>&
 *   address_type=token&type=1H&time_from=<s>&time_to=<s>`, Birdeye's price
 *   of SOL every hour. An hour is named by its start, in unix seconds. A
 *   point counts for the hour its time falls in, and an hour has one price:
 *   that of its earliest point. Birdeye's points were seen on whole hours
 *   for `type=4H` (market-trends.ts), and for `type=1H` on 2026-11-18:
 *   each stamped at its hour's start, all 720 for a 30-day request.
 * - **On every cluster.** SOL's price is the same whichever cluster the app
 *   runs on, so unlike the trends (market-trends.ts) this is fetched on
 *   devnet too. Without a key nothing is fetched, and there are no prices.
 * - **An answer never waits for Birdeye.** `prices` reads what is kept and
 *   nothing else. Where an hour it is asked for is missing, it starts a pass
 *   behind the answer, one at a time per process, and says the answer isn't
 *   complete, so the page asks again.
 * - **An hour is asked for once it has been over for 5 minutes,** time for
 *   Birdeye to take in its last trades. Until then it has no price here,
 *   and the page shows a trade of the current or the previous hour at the
 *   rate it has for now.
 * - **A kept price is final:** an hour's price doesn't change once the hour
 *   is over, so it is never asked for again.
 * - **A pass** asks for the missing hours, the newest first, in spans of at
 *   most 30 days (720 hours), each through the server's one way to Birdeye
 *   (birdeye-gate.ts), so 1.1 seconds a span at the least. A span is built
 *   around the newest hour asked for that is still missing: back over the
 *   missing hours before it first (a page's older trades, when it loads
 *   them), then on over those after it, up to the newest hour that is over,
 *   those nobody has asked for yet as well. An hour that is kept, or was
 *   answered without a price lately, ends it either way: no request names
 *   an hour that is kept, and however the hours are asked for, a year of
 *   them takes a few dozen requests at the most, not one an hour. A pass
 *   asks for each hour once at the most.
 * - **An hour Birdeye answers without a price** (no point in it, none that
 *   is a price, or an answer that isn't one) has none for an hour: it isn't
 *   asked for again before, and an answer that names it is complete
 *   meanwhile.
 * - **Where Birdeye or the way there fails** (429, a refused key, a status
 *   from 500, no answer within 10 seconds, no connection), the pass stops,
 *   and the next starts a minute later at the earliest.
 * - **What isn't a price is none:** a point without a whole time above 0,
 *   or with a price outside $0.01 to $1,000,000 a SOL (sol-usd.ts), or in
 *   an hour the request didn't ask for, is left out.
 * - **A year of hours is kept,** counted back from the current hour. Older
 *   ones are dropped, never asked for, and answered without a price.
 * - **The key goes into the requests' header and nowhere else.** A failure
 *   is logged as a code (`[market] sol-usd-hours: http_429`), each code once
 *   per pass; what Birdeye or the network said about it is dropped, since it
 *   could repeat the key.
 *
 * In memory, so per server process: market-runtime.ts keeps one on
 * `globalThis`.
 */

/** Wrapped SOL's mint: Birdeye prices SOL under it. */
const SOL_MINT = "So11111111111111111111111111111111111111112";

/** Birdeye's price history of one token, here SOL. */
export const BIRDEYE_HISTORY_PRICE_URL =
  "https://public-api.birdeye.so/defi/history_price";

/** How many hours are kept: a year's, counted back from the current hour. */
export const SOL_USD_HOURS_KEPT = 365 * 24;
/** The most hours one request to Birdeye asks for: 30 days'. */
export const SOL_USD_HOURS_PER_REQUEST = 30 * 24;
/** How long an hour has to have been over before it is asked for. */
export const SOL_USD_HOURS_SETTLE_MS = 5 * 60_000;
/** How long an hour Birdeye answered without a price counts as having none. */
export const SOL_USD_HOURS_EMPTY_MS = 60 * 60_000;
/** The least time from a pass that stopped on a failure to the next. */
export const SOL_USD_HOURS_RETRY_MS = 60_000;
/** How long Birdeye gets to answer one request. */
export const SOL_USD_HOURS_TIMEOUT_MS = 10_000;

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

/** Why a request brought no prices. Fixed words and a status: nothing of the request or the answer. */
type Failure = "timeout" | "unreachable" | `http_${number}` | "bad_answer";

/**
 * Whether a failure is Birdeye's own or the way there's: the pass stops at
 * it. A refused key (401) or too many requests (429) fail every request
 * alike, and so most likely do a status from 500, no answer in time, and
 * no connection.
 */
const stopsThePass = (failure: Failure): boolean =>
  failure === "timeout" ||
  failure === "unreachable" ||
  failure === "http_401" ||
  failure === "http_429" ||
  /^http_5[0-9]{2}$/.test(failure);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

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

/**
 * The prices of a good answer, by hour, for the hours `from` to `to`:
 * `{ success: true, data: { items: [{ unixTime, value }, …] } }`. A point
 * counts for the hour its time falls in, and the earliest point of an hour
 * is its price; what isn't a price is left out.
 */
function pricesOf(
  body: unknown,
  from: number,
  to: number
): Map<number, number> | "bad_answer" {
  if (
    !isRecord(body) ||
    body.success !== true ||
    !isRecord(body.data) ||
    !Array.isArray(body.data.items)
  )
    return "bad_answer";
  /** By hour: its earliest point so far. */
  const earliest = new Map<number, { time: number; usd: number }>();
  for (const item of body.data.items) {
    if (!isRecord(item)) continue;
    const time = item.unixTime;
    const usd = item.value;
    if (typeof time !== "number" || !Number.isSafeInteger(time) || time <= 0)
      continue;
    if (
      typeof usd !== "number" ||
      !Number.isFinite(usd) ||
      usd < SOL_USD_MIN ||
      usd > SOL_USD_MAX
    )
      continue;
    const hour = hourOf(time);
    if (hour < from || hour > to) continue;
    const before = earliest.get(hour);
    if (!before || time < before.time) earliest.set(hour, { time, usd });
  }
  return new Map([...earliest].map(([hour, point]) => [hour, point.usd]));
}

/** Whether `error` is the request's own time limit running out. */
const timedOut = (error: unknown) =>
  (error as { name?: unknown } | null)?.name === "TimeoutError";

/** One request to Birdeye: its answer's body, or why there is none. Never throws. */
async function askBirdeye(
  url: string,
  apiKey: string,
  fetchImpl: typeof fetch
): Promise<{ body: unknown } | Failure> {
  try {
    const response = await fetchImpl(url, {
      headers: {
        "X-API-KEY": apiKey,
        "x-chain": "solana",
        accept: "application/json",
      },
      signal: AbortSignal.timeout(SOL_USD_HOURS_TIMEOUT_MS),
      cache: "no-store",
      // A redirect would carry the key to wherever it points.
      redirect: "error",
    });
    if (!response.ok) {
      // Unread, the answer would keep its connection busy.
      void response.body?.cancel().catch(() => {});
      return `http_${response.status}`;
    }
    return { body: await response.json() };
  } catch (error) {
    if (timedOut(error)) return "timeout";
    // No answer at all, or one that isn't JSON.
    return error instanceof SyntaxError ? "bad_answer" : "unreachable";
  }
}

/**
 * SOL's hourly prices for this server (see above). `apiKey` is Birdeye's
 * (BIRDEYE_API_KEY); empty, there are no prices and nobody is asked.
 */
export function createSolUsdHours(options: {
  apiKey: string;
  /** The server's one way to Birdeye (birdeye-gate.ts). */
  gate: BirdeyeGate;
  /** Default: the global `fetch`. */
  fetchImpl?: typeof fetch;
  /** Default: the wall clock. */
  now?: () => number;
  /** Runs a pass with nobody waiting for it. Default: at once. */
  inBackground?: (pass: () => Promise<void>) => void;
}): SolUsdHours {
  const { apiKey, gate } = options;
  if (!apiKey)
    return { prices: () => ({ hours: [], complete: true }), kept: () => 0 };
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  const inBackground =
    options.inBackground ??
    ((pass: () => Promise<void>) => {
      void pass();
    });
  /** By hour: SOL's price in dollars. */
  const known = new Map<number, number>();
  /** By hour: when Birdeye last answered it without a price (in milliseconds, as the clock gives it). */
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

  /** Whether Birdeye answered `hour` without a price within the last hour. */
  function isEmpty(hour: number, at: number): boolean {
    const answeredAt = empty.get(hour);
    if (answeredAt === undefined) return false;
    const age = at - answeredAt;
    // An answer from "later" than now is of no known age.
    return age >= 0 && age < SOL_USD_HOURS_EMPTY_MS;
  }

  /** Whether `hour` is to be asked for: over long enough, within the year, neither kept nor answered without a price lately. */
  const isMissing = (hour: number, at: number) =>
    !known.has(hour) &&
    hour >= oldestKept(at) &&
    hour <= newestOver(at) &&
    !isEmpty(hour, at);

  /** The prices of the hours `from` to `to` from Birdeye, by hour, or why there are none. Never throws. */
  async function ask(
    from: number,
    to: number
  ): Promise<Map<number, number> | Failure> {
    // To the last second of the last hour: its point and no later one.
    const url = `${BIRDEYE_HISTORY_PRICE_URL}?address=${SOL_MINT}&address_type=token&type=1H&time_from=${from}&time_to=${to + HOUR_SECONDS - 1}`;
    const answer = await askBirdeye(url, apiKey, fetchImpl);
    if (typeof answer === "string") return answer;
    return pricesOf(answer.body, from, to);
  }

  /** Keeps what Birdeye answered for the hours `from` to `to`: the hours without a price have none for a while. */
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
    const logged = new Set<Failure>();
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
      const start = from;
      const to = until;
      for (const hour of wanted)
        if (hour >= start && hour <= to) asked.add(hour);
      const { answeredAt, answer } = await gate.run(async () => {
        const answeredAt = now();
        return { answeredAt, answer: await ask(start, to) };
      });
      if (typeof answer === "string") {
        if (!logged.has(answer)) {
          logged.add(answer);
          console.error(`[market] sol-usd-hours: ${answer}`);
        }
        if (stopsThePass(answer)) {
          stoppedAt = now();
          return;
        }
      }
      // A bad answer has no price for any of its hours.
      keep(
        start,
        to,
        typeof answer === "string" ? new Map() : answer,
        answeredAt
      );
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
        // Older than the year, or answered without a price lately: there
        // is none to be had for now.
        else if (hour < oldest || isEmpty(hour, at)) continue;
        else {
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
