"use client";

import { address, type Address } from "@solana/kit";
import { useEffect, useMemo, useRef, useState } from "react";
import useSWR from "swr";
import {
  createTokenHistoryReader,
  HistoryStopped,
  pacedReader,
  type TokenHistoryReader,
} from "../portfolio/history";
import type { Position } from "../portfolio/positions";
import { loadSaleOutcome, type SaleOutcome } from "../portfolio/sale-outcome";
import { isQuiet } from "../quiet";
import { useTradeSetup } from "./use-trade";

/** How often the outcomes are read again while My Portfolio is open: one changes only where a refund that waited is paid. */
export const SALE_OUTCOMES_REFRESH_MS = 5 * 60_000;

/** One history reader per RPC URL, for every hook on the page. */
const readers = new Map<string, TokenHistoryReader>();
function readerFor(rpcUrl: string): TokenHistoryReader {
  let reader = readers.get(rpcUrl);
  if (!reader) {
    reader = createTokenHistoryReader(rpcUrl);
    readers.set(rpcUrl, reader);
  }
  return reader;
}

/**
 * The member's own outcome in the trusted sale of each live token they hold
 * (app/lib/portfolio/sale-outcome.ts): what of their order the fill took,
 * what came back, and the tokens. Read by their own browser, for My
 * Portfolio only.
 *
 * - **After the costs** (use-token-costs.ts): nothing is read until
 *   `ready` has been true once, so that the two readings of histories don't
 *   share the node's patience at first.
 * - **Paced and quiet** as the costs' reading (history.ts: one request at
 *   a time, spaced out): before every request it asks the site's quiet
 *   switch (app/lib/quiet.ts) and whether My Portfolio is still open, and
 *   sends nothing once either says no. A reading that stopped is no
 *   failure: the next one takes it up.
 * - A token whose outcome couldn't be read this time, or that came by no
 *   trusted sale, has no entry. `outcomes` is undefined until the first
 *   reading has ended.
 */
export function useSaleOutcomes(
  wallet: string | null,
  positions: readonly Position[] | null,
  ready: boolean
): { outcomes: ReadonlyMap<Address, SaleOutcome> | undefined } {
  const { setup } = useTradeSetup();
  // Once ready, ready for good: a later reading of the costs doesn't hide
  // the outcomes read meanwhile.
  const [started, setStarted] = useState(false);
  if (ready && !started) setStarted(true);
  const open = useRef(true);
  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
    };
  }, []);
  const owner = useMemo(() => {
    try {
      return wallet ? address(wallet) : null;
    } catch {
      return null;
    }
  }, [wallet]);
  const tokens = useMemo(
    () =>
      positions?.flatMap((one) =>
        one.kind === "token"
          ? [
              {
                mint: one.token.mint as Address,
                launchedAt: one.token.launchedAt,
              },
            ]
          : []
      ) ?? null,
    [positions]
  );
  // Which tokens, as text: the same holdings read again keep the same key.
  const held = tokens
    ?.map(({ mint, launchedAt }) => `${mint}:${launchedAt}`)
    .sort()
    .join("|");

  const read = useSWR(
    started && setup && owner && tokens && tokens.length > 0 && held
      ? ([
          "sale-outcomes",
          owner,
          setup.config.cluster,
          setup.config.rpcUrl,
          setup.config.programId,
          held,
        ] as const)
      : null,
    async ([, member, , rpcUrl, programId]) => {
      const reader = pacedReader(readerFor(rpcUrl), {
        paused: () => isQuiet() || !open.current,
        now: () => Date.now(),
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      });
      const outcomes = new Map<Address, SaleOutcome>();
      for (const token of tokens ?? []) {
        try {
          const outcome = await loadSaleOutcome(reader, {
            programId,
            mint: token.mint,
            wallet: member,
            launchedAt: token.launchedAt,
          });
          if (outcome) outcomes.set(token.mint, outcome);
        } catch (error) {
          if (error instanceof HistoryStopped) throw error;
          // This token's isn't read this time; the others' are.
        }
      }
      return outcomes as ReadonlyMap<Address, SaleOutcome>;
    },
    {
      refreshInterval: SALE_OUTCOMES_REFRESH_MS,
      revalidateOnFocus: false,
      // A reading that stopped needs nothing: the next one comes.
      onErrorRetry: (error, _key, _config, revalidate, options) => {
        if (error instanceof HistoryStopped) return;
        setTimeout(() => void revalidate(options), SALE_OUTCOMES_REFRESH_MS);
      },
    }
  );
  return { outcomes: read.data };
}
