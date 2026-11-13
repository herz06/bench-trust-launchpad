import { describe, expect, test } from "bun:test";
import { rankOf, rowsOf } from "./leaderboard-rows";
import type { LeaderboardRow } from "./types";

const row = (rank: number, wallet: string): LeaderboardRow => ({
  rank,
  wallet,
  tt: null,
  value: { usd: null, sol: "1.000000000", lamports: "1000000000" },
  trustedWith: null,
});

describe("the leaderboard's rows in the browser", () => {
  test("every page's rows in order, each wallet once: its first place stands", () => {
    expect(
      rowsOf([
        { rows: [row(1, "A"), row(2, "B")] },
        // Read a moment later, from the next ranking: B moved down.
        { rows: [row(3, "B"), row(4, "C")] },
      ]).map(({ rank, wallet }) => [rank, wallet])
    ).toEqual([
      [1, "A"],
      [2, "B"],
      [4, "C"],
    ]);
    expect(rowsOf([])).toEqual([]);
  });

  test("the viewer's place among the values, the most first: one more than those worth more", () => {
    const values = [900n, 500n, 500n, 100n, 1n];
    expect(rankOf(values, 1_000n)).toBe(1);
    expect(rankOf(values, 900n)).toBe(1);
    expect(rankOf(values, 600n)).toBe(2);
    // Worth as much as two others: the first of their places.
    expect(rankOf(values, 500n)).toBe(2);
    expect(rankOf(values, 499n)).toBe(4);
    expect(rankOf(values, 1n)).toBe(5);
    // Worth less than everyone ranked: after them all.
    expect(rankOf([900n], 5n)).toBe(2);
    expect(rankOf([], 5n)).toBe(1);
    // Nothing isn't ranked.
    expect(rankOf(values, 0n)).toBeNull();
  });
});
