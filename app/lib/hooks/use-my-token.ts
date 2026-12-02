"use client";

import { address } from "@solana/kit";
import { useCallback, useMemo } from "react";
import useSWR from "swr";
import { createFeeChainReader, loadClaimable } from "../claim-fees/chain";
import type { DlmmPoolAccounts } from "../dlmm/bench-addresses";
import { fetchMyHolders, holdersFailed } from "../my-token/holders";
import { fetchMyTokenConfig, loadMyToken } from "../my-token/load";
import { createPullChainReader } from "../pull/chain";
import { retryWithNextPoll } from "./use-market";

/**
 * How often My Token reads its owner's token again: everything a pull is
 * built from stays fresh (a blockhash lasts about a minute), so pressing
 * Pull asks nobody anything (docs/creator-withdrawal-model.md, Pull without
 * warning 3).
 */
export const MY_TOKEN_POLL_MS = 20_000;

/**
 * The signed-in owner's token as their own browser reads it from the chain
 * (app/lib/my-token/load.ts), kept up to date. Bench's server is asked for
 * nothing but the pull's public config.
 *
 * - Nothing is read without a wallet.
 * - `read` is null until the first read. `failed` says the last one didn't
 *   come through: `read` is then what was read before.
 * - `refresh()` reads again now: after a close, a claim or a pull.
 */
export function useMyToken(wallet: string | null) {
  const config = useSWR("my-token-config", () => fetchMyTokenConfig(), {
    revalidateOnFocus: false,
    revalidateIfStale: false,
    onErrorRetry: retryWithNextPoll,
  });
  const ready = config.data ?? null;
  const reader = useMemo(
    () => (ready ? createPullChainReader(ready.rpcUrl) : null),
    [ready]
  );
  const read = useSWR(
    ready && reader && wallet ? (["my-token", wallet] as const) : null,
    ([, owner]) => loadMyToken(reader!, ready!, address(owner)),
    {
      refreshInterval: MY_TOKEN_POLL_MS,
      revalidateOnFocus: true,
      onErrorRetry: retryWithNextPoll,
    }
  );
  const { mutate } = read;
  const refresh = useCallback(async () => {
    await mutate();
  }, [mutate]);
  return {
    config: ready,
    read: read.data ?? null,
    failed: Boolean(config.error || read.error),
    refresh,
  };
}

/**
 * What a fee claim would pay the owner now, read in their own browser
 * (app/lib/claim-fees/chain.ts), while the token is live. `token.dlmm`: its
 * pool's accounts, as the owner's own read found them.
 */
export function useClaimable(
  config: { rpcUrl: string; programId: string } | null,
  owner: string | null,
  token: { mint: string; pool: string; dlmm: DlmmPoolAccounts } | null
) {
  const dlmm = token?.dlmm ?? null;
  const { data, error, mutate } = useSWR(
    // The pool's DLMM Pro accounts follow from the token's record, which
    // never changes: the token names them for the key.
    config && owner && token
      ? ([
          "claimable",
          config.rpcUrl,
          config.programId,
          owner,
          token.mint,
          token.pool,
        ] as const)
      : null,
    ([, rpcUrl, programId, ownerWallet, mint, pool]) =>
      loadClaimable(createFeeChainReader(rpcUrl), address(programId), {
        owner: address(ownerWallet),
        mint: address(mint),
        pool: address(pool),
        dlmm: dlmm!,
      }),
    {
      refreshInterval: MY_TOKEN_POLL_MS,
      revalidateOnFocus: true,
      onErrorRetry: retryWithNextPoll,
    }
  );
  const refresh = useCallback(async () => {
    await mutate();
  }, [mutate]);
  return { claimable: data, failed: Boolean(error), refresh };
}

/** How often the owner's holders are asked for again: as often as Bench's server reads them. */
export const MY_HOLDERS_POLL_MS = 15_000;

/** The owner's holders (GET /api/my-token/holders), once the token is live. */
export function useMyHolders(live: boolean, owner: string | null) {
  const { data, error } = useSWR(
    live && owner ? (["my-holders", owner] as const) : null,
    () => fetchMyHolders(),
    {
      refreshInterval: MY_HOLDERS_POLL_MS,
      revalidateOnFocus: true,
      onErrorRetry: retryWithNextPoll,
    }
  );
  // A token not listed yet is loading, not failed (holders.ts: holdersFailed).
  return { holders: data ?? null, failed: holdersFailed(error) };
}
