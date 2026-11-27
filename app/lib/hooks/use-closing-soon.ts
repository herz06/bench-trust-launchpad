"use client";

import { useCallback } from "react";
import useSWR from "swr";
import { fetchClosingSoon } from "../closing-soon/client";
import { retryWithNextPoll } from "./use-market";

/**
 * The signed-in owner's own "closing soon" signal (GET
 * /api/my-token/closing-soon), read while their sale is open: until when it
 * shows, null for none, undefined while it isn't read. Read when My Token
 * opens and when the tab comes back into view: only the owner's own press
 * starts one, and the page knows its answer (`set`), and the time ends it,
 * which the box works out itself.
 */
export function useClosingSoon(enabled: boolean, owner: string | null) {
  const { data, error, mutate } = useSWR(
    enabled && owner ? (["my-closing-soon", owner] as const) : null,
    () => fetchClosingSoon(),
    { revalidateOnFocus: true, onErrorRetry: retryWithNextPoll }
  );
  const set = useCallback(
    (until: number | null) => {
      void mutate({ until }, { revalidate: false });
    },
    [mutate]
  );
  return {
    until: data === undefined ? undefined : data.until,
    failed: Boolean(error),
    set,
    refresh: useCallback(() => mutate(), [mutate]),
  };
}
