/**
 * Where a live Bench token trades: its pool on Meteora DLMM Pro, and what
 * the app names that pool by.
 *
 * A token's pool is the one in the launch record the program wrote at its
 * launch (`["launch", mint]`). Whatever the app does with a pool (quote it,
 * trade on it, put a refused trade into words) goes through this folder,
 * one small file per feature, which hands the work to DLMM Pro's own code:
 *
 *   venue.ts               which pool a token trades in (this file)
 *   trade.ts               the fee, the quotes and the depth of a pool
 *   trade-instructions.ts  the instructions of one trade
 *   trade-errors.ts        the words for a trade that didn't go through
 *
 * Types and one pure function. No server-only code: it runs in a browser.
 */
import type { Address } from "@solana/kit";
import { AMM_DLMM_PRO, type LaunchRecord } from "../../generated/bench";

/**
 * A live token's pool on Meteora DLMM Pro: its mint and its pool, as the
 * launch record names them. The pool's other accounts, its range and the
 * pull's order are in the token's DLMM Pro record (`["dlmm_pool", mint]`,
 * written by the launch's first step and never changed), which a reader
 * that needs them reads itself (app/lib/dlmm/bench-addresses.ts); a trade
 * needs none of it beyond what the pool account itself says.
 */
export type DlmmVenue = { amm: "dlmm"; mint: Address; pool: Address };

/** A live token's venue. */
export type TokenVenue = DlmmVenue;

/** The AMM Bench's tokens are on, as their venues name it. */
export type AmmKind = TokenVenue["amm"];

/**
 * A launch record that doesn't name DLMM Pro: a token from the time Bench
 * also launched on another AMM (devnet's test tokens of then). Such a token
 * is retired: nothing is built for it, and the site doesn't show it.
 */
export class RetiredTokenError extends Error {
  constructor(readonly amm: number) {
    super(
      `This token was retired: its launch record names AMM ${amm}, not DLMM Pro`
    );
    this.name = "RetiredTokenError";
  }
}

/**
 * The venue of the token whose launch record this is: the mint and the pool
 * as the program recorded them at the launch.
 *
 * It takes what it reads of the record and no more. The record is the
 * chain's: a pair of addresses that a route or a page named is no venue
 * until the token's launch record has been read (app/lib/trade/chain.ts
 * does that for a trade).
 *
 * Throws `RetiredTokenError` for a record that doesn't name DLMM Pro: such
 * a token is never read as a DLMM Pro token.
 */
export function venueOf(
  record: Pick<LaunchRecord, "mint" | "pool" | "amm">
): TokenVenue {
  // THE ONE PLACE THE RECORD'S AMM BYTE IS READ. `dlmm_launch` writes
  // DLMM Pro's, with the pool and the position its first step recorded.
  if (record.amm === AMM_DLMM_PRO)
    return { amm: "dlmm", mint: record.mint, pool: record.pool };
  throw new RetiredTokenError(record.amm);
}
