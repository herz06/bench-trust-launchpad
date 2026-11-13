"use client";

import { useMemo } from "react";
import useSWR, { type Revalidator, type RevalidatorOptions } from "swr";
import useSWRInfinite from "swr/infinite";
import {
  fetchLeaderboard,
  fetchLeaderboardValues,
  type MarketRequestError,
} from "../market/client";
import { rowsOf } from "../market/leaderboard-rows";
import type { LeaderboardPayload } from "../market/types";
import { isQuiet } from "../quiet";

/** How often the leaderboard is asked again: Bench works it out at most once a minute. */
export const LEADERBOARD_POLL_MS = 30_000;
/** How many rows a page shows, and "Load more" adds. */
export const LEADERBOARD_STEP = 25;

/** A failed read is tried again with the next poll, not sooner. */
function retryWithTheNextPoll(
  _error: unknown,
  _key: string,
  _config: unknown,
  revalidate: Revalidator,
  options: Required<RevalidatorOptions>
) {
  setTimeout(() => void revalidate(options), LEADERBOARD_POLL_MS);
}

/**
 * Nothing is asked while a pull is being confirmed (app/lib/quiet.ts). SWR
 * checks the switch once for all the pages it reads again in a row, so each
 * page's read asks it too.
 */
function notWhileQuiet(): void {
  if (isQuiet()) throw new Error("Quiet while a pull is confirmed");
}

/**
 * The leaderboard, page by page, the most first (app/lib/server/
 * leaderboard-handlers.ts): `rows` are those of the pages so far, `more`
 * loads the next 25. Public: the same for everyone, never a name. Every
 * page loaded is read again together, every 30 seconds.
 *
 * Pages can still come from two rankings: an answer may be kept for 15
 * seconds, and each server works out its own. A wallet is then shown once
 * (`rowsOf`), and one that moved across a page's edge may be missing until
 * the next read.
 */
export function useLeaderboard() {
  const pages = useSWRInfinite<LeaderboardPayload>(
    (index, previous: LeaderboardPayload | null) =>
      previous && previous.rows.length < LEADERBOARD_STEP
        ? null
        : (["leaderboard", index] as const),
    (key: readonly [string, number]) => {
      notWhileQuiet();
      return fetchLeaderboard({
        offset: key[1] * LEADERBOARD_STEP,
        limit: LEADERBOARD_STEP,
      });
    },
    {
      refreshInterval: LEADERBOARD_POLL_MS,
      revalidateOnFocus: true,
      // Every page loaded is read again together, not the first alone, so
      // the pages stay as close to one ranking as they can be.
      revalidateAll: true,
      onErrorRetry: retryWithTheNextPoll,
    }
  );
  const answers = pages.data ?? null;
  const rows = useMemo(() => (answers ? rowsOf(answers) : null), [answers]);
  const first = answers?.[0] ?? null;
  return {
    /** The first page's answer: when it was worked out, the rate, how many in all; null until it has come. */
    first,
    rows,
    /** More rows than are shown. */
    hasMore: first !== null && rows !== null && rows.length < first.total,
    /** A page is on its way. */
    loadingMore:
      pages.isValidating && answers !== null && answers.length < pages.size,
    more: () => void pages.setSize(pages.size + 1),
    error: pages.error as MarketRequestError | undefined,
  };
}

/**
 * What every ranked wallet is worth, in lamports, the most first: for the
 * signed-in viewer's own place (app/lib/market/leaderboard-rows.ts:
 * rankOf). The same answer for everyone, and no wallet in the request:
 * Bench isn't told which row is the viewer's. `values` is null until they
 * have come, and while `wanted` is false (nobody signed in) they aren't
 * asked; `failed` says the last read failed.
 */
export function useLeaderboardValues(wanted: boolean): {
  values: bigint[] | null;
  failed: boolean;
} {
  const read = useSWR(
    wanted ? "leaderboard-values" : null,
    () => {
      notWhileQuiet();
      return fetchLeaderboardValues();
    },
    {
      refreshInterval: LEADERBOARD_POLL_MS,
      revalidateOnFocus: true,
      onErrorRetry: retryWithTheNextPoll,
    }
  );
  const answer = read.data?.values;
  const values = useMemo(() => (answer ? answer.map(BigInt) : null), [answer]);
  return { values, failed: Boolean(read.error) };
}
