"use client";

import { address } from "@solana/kit";
import { useCallback, useMemo } from "react";
import useSWR from "swr";
import { createPullChainReader, readPullKeysState } from "../pull/chain";
import type { PullKeysState } from "../pull/client";
import { fetchPasskeyConfig } from "../pull-keys/client";
import { retryWithNextPoll } from "./use-market";

/** How often a member's passkeys are read again while the Settings page is open. */
export const PASSKEYS_POLL_MS = 15_000;

/**
 * A signed-in member's passkeys as the chain has them, kept up to date:
 * read by their own browser from their wallet's keys account
 * (app/lib/pull/chain.ts). Bench's server is asked for nothing but where
 * the chain is reached and what the passkeys sign for.
 *
 * - Nothing is read without a wallet.
 * - `state` is undefined until the first read, and null where no passkey is
 *   set up. `failed` says the last read didn't come through: `state` is
 *   then what was read before.
 * - `readNow()` reads the keys this moment and answers them: a change of
 *   the keys is approved for exactly what the chain holds then.
 * - `refresh()` reads again for the page: after a change.
 */
export function usePasskeys(wallet: string | null) {
  const config = useSWR("passkey-config", () => fetchPasskeyConfig(), {
    revalidateOnFocus: false,
    revalidateIfStale: false,
    onErrorRetry: retryWithNextPoll,
  });
  const ready = config.data ?? null;
  const reader = useMemo(
    () => (ready ? createPullChainReader(ready.rpcUrl) : null),
    [ready]
  );
  const read = useCallback(async (): Promise<PullKeysState | null> => {
    if (!ready || !reader || !wallet)
      throw new Error("Not ready to read the chain");
    return readPullKeysState(reader, ready.programId, address(wallet));
  }, [ready, reader, wallet]);
  const state = useSWR<PullKeysState | null>(
    ready && wallet ? ["passkeys", wallet] : null,
    read,
    {
      refreshInterval: PASSKEYS_POLL_MS,
      revalidateOnFocus: true,
      onErrorRetry: retryWithNextPoll,
    }
  );
  const { mutate } = state;
  const refresh = useCallback(async () => {
    await mutate();
  }, [mutate]);
  return {
    config: ready,
    state: state.data,
    failed: Boolean(config.error || state.error),
    readNow: read,
    refresh,
  };
}
