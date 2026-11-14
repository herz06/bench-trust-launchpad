"use client";

import { address, type Address } from "@solana/kit";
import { useMemo } from "react";
import useSWR, { mutate } from "swr";
import {
  createPortfolioReader,
  loadHoldings,
  PORTFOLIO_READ_TIMEOUT_MS,
  type PortfolioReader,
} from "../portfolio/holdings";
import { positionsOf, totalsOf } from "../portfolio/positions";
import { isQuiet } from "../quiet";
import { retryWithNextPoll, useMarketTokens } from "./use-market";
import { useTradeSetup } from "./use-trade";

/**
 * How often what a member holds is read again: the header's balance shows a
 * deposit that arrives from outside within this.
 */
export const HOLDINGS_POLL_MS = 10_000;

/**
 * One reader per RPC URL, for every hook on the page. It asks the site's
 * quiet switch before every request: a read under way when Pull is pressed
 * stops before its next one, and SWR, paused too, keeps what was read.
 */
const readers = new Map<string, PortfolioReader>();
function readerFor(rpcUrl: string): PortfolioReader {
  let reader = readers.get(rpcUrl);
  if (!reader) {
    reader = createPortfolioReader(rpcUrl, PORTFOLIO_READ_TIMEOUT_MS, isQuiet);
    readers.set(rpcUrl, reader);
  }
  return reader;
}

/** `wallet` as an address; null if it is none. */
function walletOf(wallet: string | null): Address | null {
  if (!wallet) return null;
  try {
    return address(wallet);
  } catch {
    return null;
  }
}

/**
 * What the signed-in member holds (app/lib/portfolio/holdings.ts), read by
 * their own browser from the chain and kept up to date: their SOL, their
 * tokens and their deposits in trusted sales. Bench's server is asked for
 * nothing but where the chain is reached (useTradeSetup). Everything on the
 * page that shows it shares one read: the header, "You hold", the profile.
 * Like every read of the site it waits while a pull is being confirmed
 * (app/lib/quiet.ts).
 *
 * `holdings` is null until the first read. `failed` says the last read
 * didn't come through: `holdings` is then what was read before. `refresh`
 * reads again now: after a deposit, a trade or a withdrawal.
 */
export function useHoldings(wallet: string | null) {
  const owner = useMemo(() => walletOf(wallet), [wallet]);
  // Nothing is read for a visitor: they hold nothing.
  const { setup, failed: setupFailed } = useTradeSetup(owner !== null);
  const read = useSWR(
    setup && owner
      ? ([
          "holdings",
          owner,
          setup.config.rpcUrl,
          setup.config.programId,
        ] as const)
      : null,
    ([, member, rpcUrl, programId]) =>
      loadHoldings(readerFor(rpcUrl), { wallet: member, programId }),
    {
      refreshInterval: HOLDINGS_POLL_MS,
      revalidateOnFocus: true,
      onErrorRetry: retryWithNextPoll,
    }
  );
  return {
    holdings: read.data ?? null,
    setup,
    failed: setupFailed || Boolean(read.error),
    refresh: read.mutate,
  };
}

/**
 * Reads what the member holds again now, wherever it is shown: after a
 * trade, a deposit, a withdrawal, a claim or a pull has landed. Like every
 * read, not while a pull is being confirmed (app/lib/quiet.ts).
 */
export function refreshHoldings(): Promise<unknown> {
  return mutate((key) => Array.isArray(key) && key[0] === "holdings");
}

/**
 * The member's positions and what they are worth together
 * (app/lib/portfolio/positions.ts), from what they hold and the market's
 * list of live tokens, which is the same for everyone: the header's
 * portfolio and the profile's.
 *
 * `positions` and `worth` are null until both have been read. `solUsd` is
 * the market's rate, null without one: amounts are then said in SOL.
 * `rateRead` says whether the market has answered at all, so that a page
 * can wait for the rate instead of showing SOL first and dollars a moment
 * later.
 */
export function usePortfolio(wallet: string | null) {
  const { holdings, setup, failed, refresh } = useHoldings(wallet);
  const { market, error } = useMarketTokens();
  const positions = useMemo(
    () => (holdings && market ? positionsOf(holdings, market.tokens) : null),
    [holdings, market]
  );
  return {
    holdings,
    positions,
    worth: positions ? totalsOf(positions, null).value : null,
    solUsd: market?.solUsd?.usd ?? null,
    rateRead: market !== null,
    setup,
    failed: failed || Boolean(error),
    refresh,
  };
}
