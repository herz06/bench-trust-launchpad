"use client";

import useSWR, { type Revalidator, type RevalidatorOptions } from "swr";
import {
  fetchMarketToken,
  fetchMarketTokens,
  type MarketRequestError,
} from "../market/client";

/**
 * How often a page asks Bench for the market's numbers again: as often as
 * Bench's server reads them from the chain.
 */
export const MARKET_POLL_MS = 5_000;

/**
 * After a request that failed, the next one: one poll later, every time.
 * SWR stops polling while its last request has failed and leaves the rest
 * to its retries, which wait longer after each failure (up to 20 minutes).
 * For numbers that are five seconds old at the most that is too long: a
 * page must have them again as soon as Bench answers, and a token's page
 * must notice its launch. So a failure is retried at the pace of the poll:
 * a server that can't answer is asked as often as one that can, not more.
 */
function retryWithNextPoll(
  _error: unknown,
  _key: string,
  _config: unknown,
  revalidate: Revalidator,
  options: Required<RevalidatorOptions>
) {
  setTimeout(() => void revalidate(options), MARKET_POLL_MS);
}

/**
 * Every five seconds, and when the tab comes back into view. SWR doesn't
 * ask while the tab is hidden or the browser is offline, and components
 * that ask for the same numbers share one request.
 */
const POLLING = {
  refreshInterval: MARKET_POLL_MS,
  revalidateOnFocus: true,
  onErrorRetry: retryWithNextPoll,
};

/**
 * Every live token's numbers, kept up to date: price, market cap and
 * "trusted with", in dollars and in SOL (app/lib/market/types.ts).
 *
 * `market` is null until the first answer. While Bench can't be asked it
 * keeps the last answer, and `error` says why: a `MarketRequestError` with
 * the server's code.
 */
export function useMarketTokens() {
  const { data, isLoading, error, mutate } = useSWR(
    ["market", "tokens"] as const,
    () => fetchMarketTokens(),
    POLLING
  );

  return {
    market: data ?? null,
    isLoading,
    error: error as MarketRequestError | undefined,
    mutate,
  };
}

/**
 * One live token's numbers, by its number (the n in "TT n"), kept up to
 * date. Nothing is asked while `number` isn't a token number.
 *
 * `market` is null until the first answer. For a token that isn't live it
 * stays null, and `error.code` is "not_found".
 */
export function useMarketToken(number?: number | null) {
  const tokenNumber =
    typeof number === "number" && Number.isSafeInteger(number) && number >= 0
      ? number
      : null;

  const { data, isLoading, error, mutate } = useSWR(
    tokenNumber === null ? null : (["market", "token", tokenNumber] as const),
    ([, , asked]) => fetchMarketToken(asked),
    POLLING
  );

  return {
    market: data ?? null,
    isLoading,
    error: error as MarketRequestError | undefined,
    mutate,
  };
}
