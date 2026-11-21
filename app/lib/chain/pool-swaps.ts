import type { Address } from "@solana/kit";
import { BENCH_PROGRAM_ADDRESS } from "../../generated/bench";
import { placedTradesOf as dlmmPlacedTradesOf } from "./dlmm-swaps";
import {
  placedTradesOf as dammPlacedTradesOf,
  type PlacedTrade,
  type PoolTrade,
} from "./swaps";
import type { WatchTransaction } from "./transactions";

/**
 * The trades in one landed transaction of a token's pool, on whichever AMM
 * the pool is on: for the server's list of a token's trades
 * (app/lib/server/pool-trades.ts) and for a member's own browser, which
 * works out what their tokens cost from their own trades
 * (app/lib/portfolio/cost.ts). Pure, and no server-only code.
 *
 * **Nobody has to say which AMM the pool is on.** Each AMM has a reader of
 * its own, and a reader takes only the instructions that went to its own
 * program: DAMM v2's is ./swaps.ts, where what a trade is, and why Bench's
 * own swaps are none, is written out; DLMM Pro's is ./dlmm-swaps.ts. A
 * pool is an account of one program, and only that program can write to
 * it, so a swap of the pool went to the program that owns it. For a given
 * pool at most one reader therefore finds anything, and what it finds is
 * the pool's trades of that transaction, placed and numbered by that
 * reader. A transaction that swaps on other pools too, of any AMM, changes
 * nothing: every reader holds each swap against the pool.
 *
 * DAMM v2's reader goes first: a DAMM v2 pool's trades read exactly as
 * ./swaps.ts reads them.
 */

export type { PlacedTrade, PoolTrade };

/** What a reader is given of a transaction (transactions.ts). */
type TradedTransaction = Pick<
  WatchTransaction,
  "signature" | "slot" | "blockTime" | "failed" | "instructions"
>;

/**
 * One AMM's reader: the trades of `pool` among the instructions that went
 * to its program, in the order they ran; none for a transaction that
 * failed; null where the node gave no instructions.
 */
type SwapReader = (
  transaction: TradedTransaction,
  pool: Address,
  programAddress: Address
) => PlacedTrade[] | null;

/** The readers, one per AMM. */
const READERS: readonly SwapReader[] = [dammPlacedTradesOf, dlmmPlacedTradesOf];

/**
 * The trades in one transaction of `pool`, in the order they ran, each with
 * the place of its event among the transaction's instructions: pure. None
 * for a transaction that failed. null where the node gave no instructions:
 * then it can't be told.
 */
export function placedTradesOf(
  transaction: TradedTransaction,
  pool: Address,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): PlacedTrade[] | null {
  for (const read of READERS) {
    const placed = read(transaction, pool, programAddress);
    // What no reader can tell, or the pool's own AMM's trades (see above).
    if (placed === null || placed.length > 0) return placed;
  }
  return [];
}

/**
 * The trades in one transaction of `pool`, in the order they ran: pure, for
 * tests and for anyone who has the transaction as transactions.ts gives it.
 * None for a transaction that failed. null where the node gave no
 * instructions: then it can't be told.
 */
export function tradesOf(
  transaction: TradedTransaction,
  pool: Address,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): PoolTrade[] | null {
  const placed = placedTradesOf(transaction, pool, programAddress);
  return placed && placed.map(({ trade }) => trade);
}
