"use client";

import { useCallback, useState } from "react";
import useSWR, { type Revalidator, type RevalidatorOptions } from "swr";
import {
  ConnectionsRequestError,
  fetchConnections,
} from "../connections/client";
import {
  CONNECTIONS_PAGE_SIZE,
  type ConnectionsTab,
} from "../connections/screen";
import type { ConnectionsLimits } from "../connections/types";

/** How often the Connections page asks Bench for the member's lists again. */
export const CONNECTIONS_POLL_MS = 10_000;

/** After a request that failed, the next one: one poll later, every time (as use-market.ts). */
function retryWithNextPoll(
  _error: unknown,
  _key: string,
  _config: unknown,
  revalidate: Revalidator,
  options: Required<RevalidatorOptions>
) {
  setTimeout(() => void revalidate(options), CONNECTIONS_POLL_MS);
}

/**
 * The signed-in member's invites and connections, kept up to date: every
 * ten seconds, and when the tab comes back into view.
 *
 * - Nothing is asked while `enabled` is false: a member who isn't in the
 *   network yet has no lists, and Bench would refuse.
 * - `overview` is null until the first answer. While Bench can't be asked
 *   it keeps the last answer, and `error` says why.
 * - `loadMore(tab)` asks for ten more rows of a list. The rows already
 *   shown stay while the longer answer is on its way.
 */
export function useConnections(enabled: boolean) {
  const [limits, setLimits] = useState<ConnectionsLimits>({
    received: CONNECTIONS_PAGE_SIZE,
    sent: CONNECTIONS_PAGE_SIZE,
    connected: CONNECTIONS_PAGE_SIZE,
  });
  const { data, error, isValidating, mutate } = useSWR(
    enabled
      ? ([
          "connections",
          limits.received,
          limits.sent,
          limits.connected,
        ] as const)
      : null,
    () => fetchConnections(limits),
    {
      refreshInterval: CONNECTIONS_POLL_MS,
      revalidateOnFocus: true,
      keepPreviousData: true,
      onErrorRetry: retryWithNextPoll,
    }
  );

  const loadMore = useCallback((tab: ConnectionsTab) => {
    setLimits((current) => ({
      ...current,
      [tab]: current[tab] + CONNECTIONS_PAGE_SIZE,
    }));
  }, []);

  const refresh = useCallback(async () => {
    await mutate();
  }, [mutate]);

  return {
    overview: data ?? null,
    error: error as ConnectionsRequestError | undefined,
    /** A request is on its way: the first, a poll, or more rows. */
    loading: isValidating,
    loadMore,
    refresh,
  };
}
