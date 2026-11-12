"use client";

import { useCallback } from "react";
import useSWR from "swr";
import { useSession } from "../session/session";
import { fetchAccountSettings, SettingsRequestError } from "../settings/client";
import type { AccountSettings } from "../settings/types";

/**
 * The signed-in member's own email address and display name
 * (GET /api/settings), as Bench holds them. Read when the page opens and
 * when the tab comes back into view; every change answers the settings as
 * they stand, and `keep(next)` puts that answer in place without asking
 * again. Nothing is asked without a member, or for one who hasn't finished
 * signing up (Bench refuses them, and the sign-up's pop-ups stand in front
 * of the page).
 *
 * A key per member: one member's settings never show for another.
 */
export function useAccountSettings() {
  const { me } = useSession();
  const ready = me !== null && me.terms && me.onboarded;
  const { data, error, mutate } = useSWR<AccountSettings>(
    ready ? (["account-settings", me.tokenNumber] as const) : null,
    () => fetchAccountSettings(),
    { revalidateOnFocus: true }
  );
  const keep = useCallback(
    async (next: AccountSettings) => {
      await mutate(next, { revalidate: false });
    },
    [mutate]
  );
  const readAgain = useCallback(async () => {
    await mutate();
  }, [mutate]);
  return {
    settings: data ?? null,
    error: error as SettingsRequestError | undefined,
    keep,
    readAgain,
  };
}
