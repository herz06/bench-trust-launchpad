"use client";

import { useCallback } from "react";
import useSWR from "swr";
import {
  fetchPasskeyList,
  type PasskeySettingsError,
} from "../passkeys/settings-client";
import type { PasskeyList } from "../passkeys/wire";
import { useSession } from "../session/session";
import { retryWithNextPoll } from "./use-market";

/** How often the list is read again while Settings is open: a waiting passkey's date may pass. */
export const PASSKEY_LIST_POLL_MS = 60_000;

/**
 * The signed-in member's sign-in passkeys (GET /api/passkeys), as Bench
 * holds them: for every signed-in member, a finished sign-up isn't needed.
 * Read when the page opens, when the tab comes back into view and once a
 * minute; every change answers the list as it stands, and `keep(next)`
 * puts that answer in place without asking again. The Passkeys panel and
 * the email panel share it: one request, one answer.
 *
 * A key per member: one member's passkeys never show for another.
 */
export function usePasskeyList() {
  const { me } = useSession();
  const { data, error, mutate } = useSWR<PasskeyList>(
    me ? (["passkey-list", me.tokenNumber] as const) : null,
    () => fetchPasskeyList(),
    {
      refreshInterval: PASSKEY_LIST_POLL_MS,
      revalidateOnFocus: true,
      onErrorRetry: retryWithNextPoll,
    }
  );
  const keep = useCallback(
    async (next: PasskeyList) => {
      await mutate(next, { revalidate: false });
    },
    [mutate]
  );
  const readAgain = useCallback(async () => {
    await mutate();
  }, [mutate]);
  return {
    list: data ?? null,
    error: error as PasskeySettingsError | undefined,
    keep,
    readAgain,
  };
}
