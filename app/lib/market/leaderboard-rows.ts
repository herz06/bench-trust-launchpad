import type { LeaderboardPayload, LeaderboardRow } from "./types";

/**
 * The leaderboard's figures as the browser puts them together
 * (app/lib/hooks/use-leaderboard.ts, leaderboard-view.tsx). Pure: no
 * request, no React.
 */

/**
 * The rows of every page, in order, each wallet once: pages read a few
 * moments apart can come from two rankings, where a wallet may have moved
 * from one page to the next. Its first place stands.
 */
export function rowsOf(
  answers: readonly Pick<LeaderboardPayload, "rows">[]
): LeaderboardRow[] {
  const seen = new Set<string>();
  const rows: LeaderboardRow[] = [];
  for (const page of answers)
    for (const row of page.rows)
      if (!seen.has(row.wallet)) {
        seen.add(row.wallet);
        rows.push(row);
      }
  return rows;
}

/**
 * The viewer's place: 1 and how many of the ranking's `values` (lamports,
 * the most first) are worth more than `worth`, what the viewer's own browser
 * counts them as worth now (as My Portfolio counts it). Null for nothing:
 * a wallet worth nothing isn't ranked.
 *
 * Among wallets worth exactly as much, the ranking orders by address, which
 * this doesn't know: the viewer takes the first of those places. And until
 * the ranking is worked out again (once a minute), the viewer's own earlier
 * value is among the values: after a fall, they are counted one place lower
 * than they will be.
 */
export function rankOf(
  values: readonly bigint[],
  worth: bigint
): number | null {
  if (worth <= 0n) return null;
  // The values fall: find the first that isn't above `worth`.
  let low = 0;
  let high = values.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (values[middle] > worth) low = middle + 1;
    else high = middle;
  }
  return low + 1;
}
