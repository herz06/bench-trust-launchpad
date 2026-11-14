"use client";

import { useCallback, useState } from "react";
import useSWR, { type Revalidator, type RevalidatorOptions } from "swr";
import {
  fetchMarketToken,
  fetchMarketTokens,
  fetchMarketTrades,
  fetchTokenConnections,
  fetchTokenHolders,
  MarketRequestError,
} from "../market/client";
import { withNewest, withOlder, type TradesList } from "../market/trades-list";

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
export function retryWithNextPoll(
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
 * One token, by its number (the n in "TT n"), kept up to date: a live
 * token's numbers (`market.token`), or, while its trusted sale runs, that
 * sale (`market.sale`). Nothing is asked while `number` isn't a token
 * number.
 *
 * `market` is null until the first answer. For a number Bench's server
 * knows no token of it stays null, and `error.code` is "not_found": the
 * server's list of tokens is up to a minute old, so a token that was just
 * opened isn't found yet.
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

/**
 * A live token's trades, the newest first, kept up to date, with the older
 * pages a visitor has loaded below them (app/lib/market/trades-list.ts).
 * A trade shows once it is final, some seconds after it landed.
 *
 * `trades` is null until the first answer. `more` says that an older page
 * can be asked for, and `loadMore` asks for it. A component that shows
 * another token's trades is another component: give it a `key`.
 */
export function useMarketTrades(number: number) {
  const [list, setList] = useState<TradesList | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const { data, error, mutate } = useSWR(
    ["market", "trades", number] as const,
    ([, , asked]) => fetchMarketTrades(asked),
    {
      ...POLLING,
      onSuccess: (page) => setList((current) => withNewest(current, page)),
    }
  );
  // Before the first answer of this visit: what another component last had.
  const shown = list ?? (data ? withNewest(null, data) : null);
  const older = shown?.older ?? null;

  const loadMore = useCallback(async () => {
    if (older === null) return;
    setLoadingMore(true);
    try {
      const page = await fetchMarketTrades(number, older);
      setList((current) =>
        current ? withOlder(current, older, page) : current
      );
    } catch (cause) {
      // A page that can't be continued: the list starts again from the
      // newest. Anything else leaves the list as it is, to be tried again.
      if (cause instanceof MarketRequestError && cause.code === "gone") {
        setList(null);
        void mutate();
      }
    } finally {
      setLoadingMore(false);
    }
  }, [mutate, number, older]);

  return {
    trades: shown?.trades ?? null,
    more: older !== null,
    loadMore,
    loadingMore,
    error: error as MarketRequestError | undefined,
    /** Asks for the newest trades now: after a trade of one's own. */
    refresh: mutate,
  };
}

/**
 * A live token's largest holders, kept up to date as its trades are
 * (GET /api/market/tokens/<number>/holders): 20 at the most, the largest
 * first, with how many hold it in all. Each is a token number or a bare
 * wallet, never a name: who is behind a number is for the lists of people
 * to say (app/lib/people/join.ts). Bench's server reads the holders again
 * only when the token has moved, and every five minutes besides.
 *
 * `list` is null until the first answer. While Bench can't be asked it
 * keeps the last answer, and `error` says why: a `MarketRequestError` with
 * the server's code.
 */
export function useTokenHolders(number: number) {
  const { data, error } = useSWR(
    ["market", "holders", number] as const,
    ([, , asked]) => fetchTokenHolders(asked),
    POLLING
  );
  return {
    list: data ?? null,
    error: error as MarketRequestError | undefined,
  };
}

/**
 * How often a page asks Bench again who a token's owner is connected with:
 * Bench's server reads the list again at most every minute, and the list
 * itself moves only at the 10-minute marks of Bench's database.
 */
export const TOKEN_CONNECTIONS_POLL_MS = 60_000;

/** After a request for an owner's connections that failed, the next one: one poll later, every time. */
function retryWithNextConnectionsPoll(
  _error: unknown,
  _key: string,
  _config: unknown,
  revalidate: Revalidator,
  options: Required<RevalidatorOptions>
) {
  setTimeout(() => void revalidate(options), TOKEN_CONNECTIONS_POLL_MS);
}

/**
 * Who a live token's owner is connected with, kept up to date
 * (GET /api/market/tokens/<number>/connections): their token numbers, the
 * lowest first, 2,000 at the most, and how many there are in all (`total`,
 * the token's `connections`). Numbers only, never a name: who is behind a
 * number is for the lists of people to say (app/lib/people/join.ts). Asked
 * every minute and when the tab comes back into view. Nothing is asked
 * while `number` isn't a token number: pass null for a token whose owner
 * isn't confirmed (`ownerConfirmed`), which Bench answers with "not_found".
 *
 * `list` is null until the first answer. While Bench can't be asked it
 * keeps the last answer, and `error` says why: a `MarketRequestError` with
 * the server's code. `refresh` asks again now, for instance when the
 * token's count of connections has moved: the two are counted up to the
 * same mark, and a server reads both again every minute.
 */
export function useTokenConnections(number?: number | null) {
  const tokenNumber =
    typeof number === "number" && Number.isSafeInteger(number) && number >= 0
      ? number
      : null;
  const { data, error, mutate } = useSWR(
    tokenNumber === null
      ? null
      : (["market", "connections", tokenNumber] as const),
    ([, , asked]) => fetchTokenConnections(asked),
    {
      refreshInterval: TOKEN_CONNECTIONS_POLL_MS,
      revalidateOnFocus: true,
      onErrorRetry: retryWithNextConnectionsPoll,
    }
  );
  return {
    list: data ?? null,
    error: error as MarketRequestError | undefined,
    refresh: mutate,
  };
}
