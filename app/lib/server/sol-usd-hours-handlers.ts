import "server-only";
import {
  HOUR_SECONDS,
  hourOf,
  SOL_USD_HOURS_MAX_ASKED,
} from "../market/hour-rates";
import type {
  MarketErrorCode,
  MarketErrorPayload,
  SolUsdHour,
  SolUsdHoursPayload,
} from "../market/types";
import { MARKET_MAX_AGE_SECONDS } from "./market-handlers";

/**
 * GET /api/market/sol-usd/hours?at=<hour>,<hour>,… (the route file passes
 * the real dependencies; tests pass their own): SOL's price in dollars over
 * each hour named, as this server keeps it from CoinGecko, or from Birdeye
 * (sol-usd-hours.ts), for a token's page to show each trade in the
 * dollars of its own hour (decided 2026-11-18; app/lib/market/hour-rates.ts).
 *
 * - Public and read-only, for anyone: SOL's price is the same for
 *   everybody. No session is read, and nothing is taken from the request
 *   but the hours.
 * - The hours are named by their starts, in unix seconds, oldest first,
 *   each once, comma-separated in `at` (the first `at`, as the trades
 *   route reads its cursor): 200 at the most, each a whole number without
 *   a sign or a leading zero, and none after the hour that follows the
 *   current one (a chain's clock may be a little ahead of the server's).
 *   Anything else: 400 `bad_request`, and nothing is read.
 * - `{ hours: [{ at, usd }], complete }`: the hours named that have a
 *   price, oldest first, and whether that is all there is to be had of
 *   them for now (app/lib/market/types.ts: SolUsdHoursPayload). An hour
 *   before the year the server keeps is answered without a price, and
 *   isn't fetched.
 * - The answer never waits for either: what is missing is fetched behind
 *   it, and the page asks again while the answer isn't complete. Without
 *   the source's key there are no prices, and every answer is complete.
 * - Should the server's prices throw all the same: 503 `unavailable`,
 *   logged as a fixed line.
 *
 * Errors answer `{ error: { code, message } }`. Nothing a visitor does is
 * logged.
 */
export type SolUsdHoursDependencies = {
  /** The hours' prices as this server keeps them (sol-usd-hours.ts). Never waits. */
  prices(hours: readonly number[]): SolUsdHoursPayload;
  /** The server's clock, in milliseconds. */
  now(): number;
};

const CACHED = {
  "cache-control": `public, max-age=${MARKET_MAX_AGE_SECONDS}, s-maxage=${MARKET_MAX_AGE_SECONDS}`,
};
const NOT_CACHED = { "cache-control": "no-store" };

function errorResponse(status: number, code: MarketErrorCode, message: string) {
  const body: MarketErrorPayload = { error: { code, message } };
  return Response.json(body, { status, headers: NOT_CACHED });
}

/** One hour as a request names it: a whole number, no sign, no leading zero, no more than 12 digits. */
const HOUR = /^[1-9][0-9]{0,11}$/;

/** A price as the route answers it: a finite number of dollars per SOL, above 0. */
const isPrice = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value > 0;

/**
 * The hours `at` names, or why it names none (the 400's message). `now` is
 * the server's clock, in milliseconds.
 */
export function hoursNamed(at: string | null, now: number): number[] | string {
  if (typeof at !== "string" || at === "") return "Name the hours";
  const parts = at.split(",");
  if (parts.length > SOL_USD_HOURS_MAX_ASKED)
    return `At most ${SOL_USD_HOURS_MAX_ASKED} hours at a time`;
  const hours: number[] = [];
  for (const part of parts) {
    if (!HOUR.test(part)) return "Not a list of hours";
    const hour = Number(part);
    if (hour % HOUR_SECONDS !== 0) return "Not a list of hours";
    // Oldest first, each once.
    if (hours.length > 0 && hour <= hours[hours.length - 1])
      return "Not a list of hours";
    hours.push(hour);
  }
  // The hour after the current one at the latest.
  if (hours[hours.length - 1] > hourOf(now / 1000) + HOUR_SECONDS)
    return "An hour that hasn't begun";
  return hours;
}

/**
 * GET /api/market/sol-usd/hours (see above). `at` is the query's `at` as
 * it came, or null where it has none.
 */
export async function handleSolUsdHours(
  at: string | null,
  deps: SolUsdHoursDependencies
): Promise<Response> {
  const hours = hoursNamed(at, deps.now());
  if (typeof hours === "string")
    return errorResponse(400, "bad_request", hours);
  try {
    const answer = deps.prices(hours);
    const named = new Set(hours);
    // Checked again, and written out field by field: an hour named, once,
    // in order, with a price.
    const found: SolUsdHour[] = [];
    for (const hour of Array.isArray(answer?.hours) ? answer.hours : []) {
      if (!named.has(hour?.at) || !isPrice(hour.usd)) continue;
      if (found.length > 0 && hour.at <= found[found.length - 1].at) continue;
      found.push({ at: hour.at, usd: hour.usd });
    }
    const body: SolUsdHoursPayload = {
      hours: found,
      complete: answer?.complete === true,
    };
    return Response.json(body, { headers: CACHED });
  } catch {
    console.error("[market] sol-usd-hours failed");
    return errorResponse(
      503,
      "unavailable",
      "SOL's past prices can't be read right now"
    );
  }
}
