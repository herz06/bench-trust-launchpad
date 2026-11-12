"use client";

import { address, type Address } from "@solana/kit";
import { useEffect, useMemo, useRef, useState } from "react";
import useSWR from "swr";
import { browserCostStore } from "../portfolio/cost-store";
import {
  createTokenHistoryReader,
  type TokenHistoryReader,
} from "../portfolio/history";
import { loadTokenCosts, type TokenCost } from "../portfolio/load-costs";
import type { Position } from "../portfolio/positions";
import { isQuiet } from "../quiet";
import { useTradeSetup } from "./use-trade";

/**
 * How often what the tokens cost is worked out again while nothing held has
 * changed: only what is newer than the last reading is read
 * (app/lib/portfolio/cost-store.ts).
 */
export const COSTS_REFRESH_MS = 60_000;

/**
 * A reading that stopped before its end: the site went quiet (a pull being
 * confirmed), or what is held changed or My Portfolio was left, so a newer
 * reading takes its place. No failure.
 */
class CostsStopped extends Error {
  constructor() {
    super("The reading stopped before its end");
    this.name = "CostsStopped";
  }
}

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

/** What a reading worked out, and for what was held. */
type Reading = { held: string; costs: ReadonlyMap<Address, TokenCost> };

/**
 * What each token position cost (app/lib/portfolio/load-costs.ts): the
 * average cost of the tokens held now, from the history of their accounts,
 * read by the member's own browser and kept in it between visits. Only My
 * Portfolio asks for it: a history is many requests, so it isn't read on
 * every page.
 *
 * - It is worked out again when what is held changes (a trade, a payout),
 *   and once a minute: the key is what is held.
 * - **What is shown was worked out for what is held now:** a reading kept
 *   from an earlier, equal holding (500 bought, then 500 sold) can be of
 *   another history, so a cost shows only once a reading for what is held
 *   now has ended in this view.
 * - **Every request first asks the site's quiet switch** (app/lib/quiet.ts):
 *   from the press of Pull until the pull has ended, a reading stops before
 *   its next request. SWR drops what a paused reading answers; the next
 *   reading, a minute later or when what is held changes, takes it up from
 *   what was kept.
 * - A reading stops too, before its next request, once what is held has
 *   changed or My Portfolio has been left: two never read at once.
 *
 * `costs` is undefined until it has been worked out for what is held now,
 * and holds no entry for a mint that couldn't be finished; `failed` says
 * the last reading failed as a whole.
 */
export function useTokenCosts(
  wallet: string | null,
  positions: readonly Position[] | null
) {
  const { setup } = useTradeSetup();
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
                pool: one.token.pool as Address,
                accounts: one.accounts,
                amount: one.amount,
              },
            ]
          : []
      ) ?? null,
    [positions]
  );
  // What is held, as text: the same holdings read again keep the same key.
  const held = tokens
    ?.map(({ mint, amount, accounts }) =>
      [mint, amount, [...accounts].sort().join(",")].join(":")
    )
    .sort()
    .join("|");

  // What is held now, and whether this view is still open: a reading for
  // anything else stops before its next request. Set before SWR's own
  // effect starts the reading for a new key.
  const current = useRef(held);
  const open = useRef(true);
  useEffect(() => {
    current.current = held;
  }, [held]);
  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
    };
  }, []);
  // The holding for which a reading has ended in this view.
  const [ended, setEnded] = useState<string | null>(null);

  const read = useSWR(
    setup && owner && tokens && held !== undefined
      ? ([
          "token-costs",
          owner,
          setup.config.cluster,
          setup.config.rpcUrl,
          setup.config.programId,
          held,
        ] as const)
      : null,
    async ([, member, cluster, rpcUrl, programId, mine]): Promise<Reading> => {
      const { costs, stopped } = await loadTokenCosts(
        {
          reader: readerFor(rpcUrl),
          store: browserCostStore({ cluster, programId, wallet: member }),
          paused: () => isQuiet() || !open.current || current.current !== mine,
        },
        { wallet: member, programId, tokens: tokens ?? [] }
      );
      if (stopped) throw new CostsStopped();
      return { held: mine, costs };
    },
    {
      refreshInterval: COSTS_REFRESH_MS,
      revalidateOnFocus: false,
      onSuccess: (reading) => setEnded(reading.held),
      // A failed reading is tried again a minute later. One that stopped
      // needs nothing: a newer reading is under way, or the next one comes.
      onErrorRetry: (error, _key, _config, revalidate, options) => {
        if (error instanceof CostsStopped) return;
        setTimeout(() => void revalidate(options), COSTS_REFRESH_MS);
      },
    }
  );
  const reading = read.data;
  return {
    costs:
      reading && held !== undefined && reading.held === held && ended === held
        ? reading.costs
        : undefined,
    failed: Boolean(read.error) && !(read.error instanceof CostsStopped),
  };
}
