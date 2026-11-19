import { formatSol, lamportsLabel } from "../money";
import type {
  MarketPastAmount,
  MarketTrade,
  SolUsdHoursPayload,
  SolUsdRate,
} from "./types";

/**
 * A trade's amount in the dollars of its own hour (decided 2026-11-18):
 * SOL's price over each whole hour, as Bench's server keeps it from
 * Birdeye (app/lib/server/sol-usd-hours.ts, GET /api/market/sol-usd/hours),
 * and how a page puts a trade's SOL into dollars with it. Pure, so a page
 * only draws it; no server-only code, so the server's route and the
 * browser read the same hours.
 *
 * An hour is named by its start, in unix seconds: a whole hour of UTC.
 */

/** An hour, in seconds. */
export const HOUR_SECONDS = 3_600;

/**
 * The most hours one request to the route may name. A page that shows
 * trades of more hours asks for them in several requests (client.ts:
 * fetchSolUsdHours).
 */
export const SOL_USD_HOURS_MAX_ASKED = 200;

/** SOL's price by the hour: an hour's start, in unix seconds, to dollars per SOL. */
export type HourRates = ReadonlyMap<number, number>;

/** The start of the hour that `seconds` (unix time) falls in. */
export const hourOf = (seconds: number): number =>
  Math.floor(seconds / HOUR_SECONDS) * HOUR_SECONDS;

/** A time as the routes give it: unix seconds, a whole number above 0. */
const isTime = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/** A rate a page may show dollars at: a finite number of dollars per SOL, above 0. */
const isRate = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value > 0;

/**
 * The hours of `trades` that have a time, each once, oldest first: what a
 * page asks the route for. A trade without a time has no hour.
 */
export function tradeHours(
  trades: readonly Pick<MarketTrade, "at">[] | null | undefined
): number[] {
  const hours = new Set<number>();
  for (const trade of trades ?? [])
    if (isTime(trade?.at)) hours.add(hourOf(trade.at));
  return [...hours].sort((a, b) => a - b);
}

/** The route's answer as rates by hour; none without an answer. */
export function hourRates(
  answer: Pick<SolUsdHoursPayload, "hours"> | null | undefined
): HourRates {
  const rates = new Map<number, number>();
  for (const hour of answer?.hours ?? [])
    if (isTime(hour?.at) && hour.at % HOUR_SECONDS === 0 && isRate(hour.usd))
      rates.set(hour.at, hour.usd);
  return rates;
}

/**
 * The dollars per SOL a trade's amount is shown at:
 * - the price of the trade's hour, where Bench has it (`rates`, from
 *   `useSolUsdHours`);
 * - else, for a trade of the current or the previous hour, the rate the
 *   page has for now (`live`: the token's answer's `solUsd`), where it has
 *   one. Bench asks for an hour's price once the hour has been over for a
 *   few minutes, so the newest trades have none for a while. Which hour is
 *   current goes by `now`, in unix seconds: the page's `readAt`, the
 *   server's time, as "ago" counts from it. A trade "later" than `now` is
 *   of the current hour;
 * - else null: the amount shows in SOL alone. Nothing is ever shown as
 *   dollars that isn't: an older trade is never put at today's rate.
 */
export function tradeUsdRate(
  at: number | null,
  rates: HourRates | null | undefined,
  live: Pick<SolUsdRate, "usd"> | null | undefined,
  now: number
): number | null {
  if (!isTime(at)) return null;
  const hour = hourOf(at);
  const kept = rates?.get(hour);
  if (isRate(kept)) return kept;
  const recent = hour >= hourOf(now) - HOUR_SECONDS;
  const liveUsd = live?.usd;
  return recent && isRate(liveUsd) ? liveUsd : null;
}

/**
 * A trade's amount as its row shows it: "$1.20 (0.006 SOL)", the dollars
 * at `usdPerSol` to the cent (money.ts: lamportsLabel, "<$0.01" for less
 * than half a cent) and the SOL to three decimal places (formatSol); the
 * SOL alone, "0.006 SOL", without a rate. An amount that isn't a whole
 * number of lamports in full counts as none, as the page's other amounts
 * do.
 */
export function tradeAmountLabel(
  amount: Pick<MarketPastAmount, "lamports">,
  usdPerSol: number | null
): string {
  const lamports = /^[0-9]+$/.test(amount.lamports)
    ? BigInt(amount.lamports)
    : 0n;
  return isRate(usdPerSol)
    ? `${lamportsLabel(lamports, usdPerSol)} (${formatSol(lamports)})`
    : formatSol(lamports);
}
