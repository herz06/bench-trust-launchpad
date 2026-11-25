import type { Address, Signature } from "@solana/kit";

/**
 * A trade in a token's pool, as a landed transaction tells it: what the
 * server lists as a token's trades (app/lib/server/pool-trades.ts) and what
 * a member's own browser works out its tokens' cost from
 * (app/lib/portfolio/cost.ts). DLMM Pro's reader finds them
 * (./dlmm-swaps.ts, through ./pool-swaps.ts), where what a trade is, and
 * why Bench's own swaps are none, is written out.
 */
export type PoolTrade = {
  signature: Signature;
  /** Its place among the pool's trades of its transaction, from 0. */
  ordinal: number;
  slot: bigint;
  /** Unix time, in seconds, of its block; null if the node didn't say. */
  blockTime: number | null;
  side: "buy" | "sell";
  /** What the trader paid (a buy) or received (a sale), in lamports. */
  lamports: bigint;
  /** What the trader received (a buy) or sold (a sale), in the token's base units. */
  tokens: bigint;
  /** The pool's price after the trade: sqrt(lamports per base unit) in Q64.64. */
  sqrtPriceAfter: bigint;
  /** The wallet that traded. */
  trader: Address;
};

/** A trade, with the place among the transaction's instructions of the event that told it. */
export type PlacedTrade = { trade: PoolTrade; at: number };
