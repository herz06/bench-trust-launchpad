import { describe, expect, test } from "bun:test";
import type { Signature } from "@solana/kit";
import {
  ACCOUNT,
  createAccountRan,
  dlmmSwapOf,
  OTHER_POOL,
  otherRan,
  POOL,
  STRANGER,
  WALLET,
} from "../portfolio/test-history";
import { placedTradesOf as dlmmPlacedTradesOf } from "./dlmm-swaps";
import { placedTradesOf, tradesOf } from "./pool-swaps";
import { benchDlmmRan } from "./test-dlmm-swaps";
import { type WatchInstruction, type WatchTransaction } from "./transactions";

/**
 * pool-swaps.ts: a pool's trades in a transaction, read by DLMM Pro's
 * reader. On made-up transactions of a pool on DLMM Pro it has to tell
 * exactly what that reader tells (dlmm-swaps.ts): the same trades, placed
 * and numbered the same. What a trade is, is held by dlmm-swaps.test.ts.
 * No network.
 */

const landed = (
  instructions: readonly WatchInstruction[] | null
): WatchTransaction => ({
  signature: "1".repeat(64) as Signature,
  slot: 7n,
  blockTime: 1_794_400_000n,
  failed: false,
  accountKeys: [],
  preTokenBalances: [],
  postTokenBalances: [],
  logMessages: [],
  instructions,
});

describe("a pool's trades, read by its AMM's reader", () => {
  test("several swaps in one transaction, Bench's own among them: only the members', each at its event", () => {
    // A pull's sale into its order: the swap that follows dlmm_withdraw_all,
    // signed with the account the pull signs its swap with.
    const own = [
      benchDlmmRan("dlmm_withdraw_all", WALLET),
      ...dlmmSwapOf({
        side: "sell",
        trader: WALLET,
        account: ACCOUNT,
        lamports: 1n,
        tokens: 1n,
      }),
    ];
    const sale = dlmmSwapOf({
      side: "sell",
      trader: STRANGER,
      account: ACCOUNT,
      lamports: 3n,
      tokens: 5n,
    });
    const buy = dlmmSwapOf({
      side: "buy",
      trader: STRANGER,
      account: ACCOUNT,
      lamports: 7n,
      tokens: 11n,
    });
    const transaction = landed([
      createAccountRan(WALLET, ACCOUNT),
      ...own,
      ...sale,
      ...buy,
    ]);
    const placed = placedTradesOf(transaction, POOL)!;
    expect(placed.map(({ trade }) => [trade.ordinal, trade.side])).toEqual([
      [0, "sell"],
      [1, "buy"],
    ]);
    // Each at its event: the account's creation and the pull (its call and
    // the four of its swap) come first, and a swap's event is its fourth.
    expect(placed.map(({ at }) => at)).toEqual([9, 13]);
    expect(placed).toEqual(dlmmPlacedTradesOf(transaction, POOL)!);
    expect(tradesOf(transaction, POOL)).toEqual(
      placed.map(({ trade }) => trade)
    );
    // Held against the pool: another pool has none of them.
    expect(placedTradesOf(transaction, OTHER_POOL)).toEqual([]);
  });

  test("a transaction that swaps on no AMM holds none", () => {
    const transaction = landed([
      createAccountRan(WALLET, ACCOUNT),
      otherRan(WALLET, POOL),
    ]);
    expect(placedTradesOf(transaction, POOL)).toEqual([]);
    expect(tradesOf(transaction, POOL)).toEqual([]);
    expect(placedTradesOf(landed([]), POOL)).toEqual([]);
  });

  test("a transaction that failed holds none; one without instructions can't be told", () => {
    const sale = dlmmSwapOf({
      side: "sell",
      trader: STRANGER,
      account: ACCOUNT,
      lamports: 3n,
      tokens: 5n,
    });
    expect(placedTradesOf({ ...landed(sale), failed: true }, POOL)).toEqual([]);
    expect(tradesOf({ ...landed(sale), failed: true }, POOL)).toEqual([]);
    expect(placedTradesOf(landed(null), POOL)).toBeNull();
    expect(tradesOf(landed(null), POOL)).toBeNull();
  });
});
