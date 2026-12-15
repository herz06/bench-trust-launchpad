import "server-only";
import { HOUR_SECONDS } from "../market/hour-rates";
import { askCoinGecko, COINGECKO_URL, failsEveryRequest } from "./coingecko";
import { isSolUsd } from "./sol-usd";
import type { HoursSource } from "./sol-usd-hours";

/**
 * SOL's price by the hour from CoinGecko's API, with the key of Bench's plan
 * (COINGECKO_API_KEY), for the server's store of them (sol-usd-hours.ts):
 * the default since 2026-12-14 (docs/docs-index.md, step 61).
 *
 * - **The request:** `GET /coins/solana/market_chart/range?vs_currency=usd&
 *   from=<s>&to=<s>&interval=hourly`, one credit, 30 days' hours at the
 *   most. CoinGecko has a point on every whole hour: 721 of 721 over the
 *   last 30 days and 697 of 697 over 29 days a year back, each stamped on
 *   the hour exactly (checked 2026-12-14).
 * - **An hour's price is the point at its end.** Birdeye stamps the price at
 *   an hour's end with the hour's start, and CoinGecko stamps it with the
 *   moment itself: 12:00 to 13:00 has the point of 13:00. Over 48 hours that
 *   was 0.03% from Birdeye's price on average and 0.13% at most, and the
 *   point at the hour's start 0.33% and 1.23%.
 * - **A point a few minutes off its hour counts too,** should CoinGecko ever
 *   stamp them so: up to 5 minutes either side, the nearest one. Anything
 *   further off is no hour's price.
 * - **No two requests in a row ask for the same span.** CoinGecko answers a
 *   span from what it kept of it when it was last asked, for 20 minutes and
 *   longer, and an hour's price takes some minutes to be there (seen
 *   2026-12-14). Asked for again as it was, an hour answered too early would
 *   stay without a price. So each request begins up to a day earlier than it
 *   has to, an hour more than the one before, and what it brings besides is
 *   left out.
 * - **What isn't a price is none:** a point without a time, or with a price
 *   outside $0.01 to $1,000,000 a SOL (sol-usd.ts), or of an hour the
 *   request didn't ask for, is left out.
 */

/** CoinGecko's prices of SOL over a span of time. */
export const COINGECKO_SOL_RANGE_URL = `${COINGECKO_URL}/coins/solana/market_chart/range`;
/** How far from a whole hour a point may be to count as that hour's, in seconds: 5 minutes. */
export const COINGECKO_HOUR_SLACK_SECONDS = 300;
/** How many requests in a row ask for spans that all begin at another hour: a day's. */
export const COINGECKO_SPANS_IN_TURN = 24;
/** Until how long after an hour's end CoinGecko's price of it may only be late: an hour. */
export const COINGECKO_LATE_FOR_MS = 60 * 60_000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The prices of a good answer, by the hour they end, for the hours `from` to
 * `to`: `{ prices: [[<unix milliseconds>, <dollars>], …], … }`.
 */
function pricesOf(
  body: unknown,
  from: number,
  to: number
): Map<number, number> | "bad_answer" {
  if (!isRecord(body) || !Array.isArray(body.prices)) return "bad_answer";
  /** By hour: its nearest point so far. */
  const nearest = new Map<number, { off: number; usd: number }>();
  for (const point of body.prices as unknown[]) {
    if (!Array.isArray(point)) continue;
    const [ms, usd] = point as unknown[];
    if (typeof ms !== "number" || !Number.isFinite(ms) || !isSolUsd(usd))
      continue;
    const end = Math.round(ms / 1000 / HOUR_SECONDS) * HOUR_SECONDS;
    const off = Math.abs(ms / 1000 - end);
    const hour = end - HOUR_SECONDS;
    if (off > COINGECKO_HOUR_SLACK_SECONDS || hour < from || hour > to)
      continue;
    const before = nearest.get(hour);
    if (!before || off < before.off) nearest.set(hour, { off, usd });
  }
  return new Map([...nearest].map(([hour, point]) => [hour, point.usd]));
}

/**
 * SOL's hourly prices from CoinGecko. `apiKey` is CoinGecko's
 * (COINGECKO_API_KEY); empty, there is no source.
 */
export function createCoinGeckoHours(options: {
  apiKey: string;
  /** Default: the global `fetch`. */
  fetchImpl?: typeof fetch;
}): HoursSource | null {
  const { apiKey } = options;
  if (!apiKey) return null;
  const fetchImpl = options.fetchImpl ?? fetch;
  /** How many requests were made. */
  let requests = 0;
  return {
    async ask(from, to) {
      // From the first hour's end to the last one's, and some hours before
      // it, so that this span is another than the last request's.
      const earlier = (requests++ % COINGECKO_SPANS_IN_TURN) * HOUR_SECONDS;
      const first =
        from + HOUR_SECONDS - COINGECKO_HOUR_SLACK_SECONDS - earlier;
      const last = to + HOUR_SECONDS + COINGECKO_HOUR_SLACK_SECONDS;
      const url = `${COINGECKO_SOL_RANGE_URL}?vs_currency=usd&from=${first}&to=${last}&interval=hourly&precision=full`;
      const answer = await askCoinGecko(url, apiKey, fetchImpl);
      return typeof answer === "string"
        ? answer
        : pricesOf(answer.body, from, to);
    },
    failsEveryRequest,
    lateForMs: COINGECKO_LATE_FOR_MS,
  };
}
