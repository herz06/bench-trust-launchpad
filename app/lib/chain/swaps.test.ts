import { describe, expect, test } from "bun:test";
import type { Address, Signature } from "@solana/kit";
import { BENCH_PROGRAM_ADDRESS } from "../../generated/bench";
import {
  ACCOUNT,
  benchSwapRan,
  createAccountRan,
  POOL,
  STRANGER,
  swapRan,
  WALLET,
} from "../portfolio/test-history";
import tt12 from "../server/test-fixtures/pool-trades/tt12.json";
import { placedTradesOf, tradesOf } from "./swaps";
import {
  toWatchTransaction,
  type RpcTransaction,
  type WatchInstruction,
  type WatchTransaction,
} from "./transactions";

/**
 * swaps.ts: the trades of a transaction with the place of the event that
 * told each. What a trade is (and what isn't one) is held by
 * pool-trades.test.ts, through `tradesOf`, on every recorded transaction
 * and on made-up ones; here, that the places are right, and that both
 * functions tell the same trades.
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

describe("a trade with its place", () => {
  test("TT 12's member's buy: the event is the swap's fourth instruction after the account's creation", () => {
    const [signature, recorded] = Object.entries(tt12.transactions).find(
      ([key]) => key.startsWith("58HioFL3")
    )!;
    const buy = toWatchTransaction(signature as Signature, {
      ...(recorded as unknown as RpcTransaction),
      slot: BigInt(recorded.slot),
      blockTime: BigInt(recorded.blockTime!),
    });
    const placed = placedTradesOf(buy, tt12.pool as Address)!;
    expect(placed).toHaveLength(1);
    const event = buy.instructions![placed[0].at];
    // Anchor's tag for an event sent as an instruction.
    expect([...event.data.slice(0, 8)]).toEqual([
      228, 69, 165, 46, 81, 203, 154, 29,
    ]);
    expect(placed.map(({ trade }) => trade)).toEqual(
      tradesOf(buy, tt12.pool as Address)!
    );
  });

  test("several swaps in one transaction: each at its event, in the order they ran", () => {
    const sale = swapRan({
      side: "sell",
      trader: WALLET,
      account: ACCOUNT,
      lamports: 3n,
      tokens: 5n,
    });
    const buy = swapRan({
      side: "buy",
      trader: STRANGER,
      account: ACCOUNT,
      lamports: 7n,
      tokens: 11n,
    });
    const instructions = [createAccountRan(WALLET, ACCOUNT), ...sale, ...buy];
    const placed = placedTradesOf(landed(instructions), POOL)!;
    // Each swap is four instructions: the swap, two transfers, the event.
    expect(
      placed.map(({ at, trade }) => [at, trade.ordinal, trade.side])
    ).toEqual([
      [4, 0, "sell"],
      [8, 1, "buy"],
    ]);
    expect(placed.map(({ trade }) => trade)).toEqual(
      tradesOf(landed(instructions), POOL)!
    );
  });

  test("Bench's own swap holds no trade, and its place counts all the same", () => {
    const own = benchSwapRan("withdraw_all", WALLET, {
      side: "sell",
      account: ACCOUNT,
      lamports: 1n,
      tokens: 1n,
    });
    // Someone else's buy right after it: a trade (the same signer's would
    // be Bench's own too, as nothing of Bench's ran between).
    const after = swapRan({
      side: "buy",
      trader: STRANGER,
      account: ACCOUNT,
      lamports: 2n,
      tokens: 2n,
    });
    expect(
      placedTradesOf(
        landed([...own, ...after]),
        POOL,
        BENCH_PROGRAM_ADDRESS
      )!.map(({ at }) => at)
    ).toEqual([own.length + 3]);
  });

  test("a transaction that failed holds none; one without instructions can't be told", () => {
    expect(placedTradesOf({ ...landed([]), failed: true }, POOL)).toEqual([]);
    expect(placedTradesOf(landed(null), POOL)).toBeNull();
    expect(tradesOf(landed(null), POOL)).toBeNull();
  });
});
