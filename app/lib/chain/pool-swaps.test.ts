import { describe, expect, test } from "bun:test";
import type { Address, Signature } from "@solana/kit";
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
import tt12 from "../server/test-fixtures/pool-trades/tt12.json";
import tt15 from "../server/test-fixtures/pool-trades/tt15.json";
import { placedTradesOf as dlmmPlacedTradesOf } from "./dlmm-swaps";
import { placedTradesOf, tradesOf } from "./pool-swaps";
import {
  placedTradesOf as dammPlacedTradesOf,
  tradesOf as dammTradesOf,
} from "./swaps";
import { benchDlmmRan } from "./test-dlmm-swaps";
import {
  toWatchTransaction,
  type RpcTransaction,
  type WatchInstruction,
  type WatchTransaction,
} from "./transactions";

/**
 * pool-swaps.ts: a pool's trades in a transaction, read by the reader of the
 * AMM the pool is on. On made-up transactions of a pool on DLMM Pro it has
 * to tell exactly what DLMM Pro's reader tells (dlmm-swaps.ts): the same
 * trades, placed and numbered the same. On the transactions recorded from
 * devnet's pools on DAMM v2, what DAMM v2's reader tells (swaps.ts), until
 * DAMM v2 leaves the app. What a trade is, is held by dlmm-swaps.test.ts.
 * No network.
 */

/** A fixture file: a pool and its transactions, as the node gave them. */
type Recorded = {
  pool: string;
  transactions: Record<
    string,
    {
      slot: number;
      blockTime: number | null;
      meta: unknown;
      transaction: unknown;
    }
  >;
};

/** Every recorded transaction of a pool, as transactions.ts gives it. */
const recorded = (file: Recorded) =>
  Object.entries(file.transactions).map(([signature, found]) =>
    toWatchTransaction(signature as Signature, {
      slot: BigInt(found.slot),
      blockTime: found.blockTime === null ? null : BigInt(found.blockTime),
      meta: found.meta as RpcTransaction["meta"],
      transaction: found.transaction as RpcTransaction["transaction"],
    })
  );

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
  test("every recorded transaction of TT 12's and TT 15's pools: what DAMM v2's reader tells, placed and numbered the same", () => {
    let trades = 0;
    for (const file of [tt12, tt15]) {
      const pool = file.pool as Address;
      const transactions = recorded(file);
      expect(transactions.length).toBeGreaterThan(2);
      for (const transaction of transactions) {
        const placed = placedTradesOf(transaction, pool);
        expect(placed).toEqual(dammPlacedTradesOf(transaction, pool));
        expect(tradesOf(transaction, pool)).toEqual(
          dammTradesOf(transaction, pool)
        );
        trades += placed?.length ?? 0;
      }
    }
    // Launches, pulls and claims are among them, and members' trades too.
    expect(trades).toBeGreaterThan(3);
  });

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
