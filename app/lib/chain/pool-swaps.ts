import type { Address } from "@solana/kit";
import { BENCH_PROGRAM_ADDRESS } from "../../generated/bench";
import { placedTradesOf as dlmmPlacedTradesOf } from "./dlmm-swaps";
import type { PlacedTrade, PoolTrade } from "./swaps";
import type { WatchTransaction } from "./transactions";

/**
 * The trades in one landed transaction of a token's pool: for the server's
 * list of a token's trades (app/lib/server/pool-trades.ts) and for a
 * member's own browser, which works out what their tokens cost from their
 * own trades (app/lib/portfolio/cost.ts). Pure, and no server-only code.
 *
 * DLMM Pro's reader (./dlmm-swaps.ts) takes only the instructions that went
 * to DLMM Pro, and holds each swap against the pool: a transaction that
 * swaps on other pools too changes nothing.
 */

export type { PlacedTrade, PoolTrade };

/** What the reader is given of a transaction (transactions.ts). */
type TradedTransaction = Pick<
  WatchTransaction,
  "signature" | "slot" | "blockTime" | "failed" | "instructions"
>;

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
  return dlmmPlacedTradesOf(transaction, pool, programAddress);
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
