/**
 * Where a live Bench token trades: the AMM its pool is on, and what the app
 * names that pool by.
 *
 * A token's pool is on one AMM, chosen at its launch and kept in the launch
 * record the program wrote then (`["launch", mint]`). Today that is Meteora
 * DAMM v2 for every token. A second AMM is being added beside it, so
 * whatever the app does with a pool (quote it, trade on it, put a refused
 * trade into words) goes through a switch in this folder, one small file
 * per feature, which hands the work to the AMM's own code:
 *
 *   venue.ts               which AMM a token is on (this file)
 *   trade.ts               the fee, the quotes and the depth of a pool
 *   trade-instructions.ts  the instructions of one trade
 *   trade-errors.ts        the words for a trade that didn't go through
 *
 * To add an AMM: its venue joins `TokenVenue` below and `venueOf` gets a
 * case for the record's AMM byte. `AmmKind` then has a second member, and
 * the compiler names every switch that has no case for it yet.
 *
 * Types and one pure function. No server-only code: it runs in a browser.
 */
import type { Address } from "@solana/kit";
import { AMM_DAMM_V2, type LaunchRecord } from "../../generated/bench";

/** A token whose pool is on Meteora DAMM v2: its mint and its pool. Every other address of DAMM v2's that the app names for the token follows from the two. */
export type DammVenue = { amm: "damm"; mint: Address; pool: Address };

/** A live token's venue: one member per AMM, told apart by `amm`. */
export type TokenVenue = DammVenue;

/** The AMMs Bench's tokens are on, as their venues name them. */
export type AmmKind = TokenVenue["amm"];

/** A launch record names an AMM this app has no code for. */
export class UnknownAmmError extends Error {
  constructor(readonly amm: number) {
    super(`A launch record names AMM ${amm}, which this app can't use`);
    this.name = "UnknownAmmError";
  }
}

/**
 * The venue of the token whose launch record this is: the mint and the pool
 * as the program recorded them at the launch, on the AMM the record names.
 *
 * It takes what it reads of the record and no more. The record is the
 * chain's: a pair of addresses that a route or a page named is no venue
 * until the token's launch record has been read (app/lib/trade/chain.ts
 * does that for a trade).
 *
 * Throws `UnknownAmmError` for an AMM this app has no code for: such a
 * token is never read as another AMM's.
 */
export function venueOf(
  record: Pick<LaunchRecord, "mint" | "pool" | "amm">
): TokenVenue {
  // THE ONE PLACE THE RECORD'S AMM BYTE IS READ. Nothing else decides which
  // AMM a token is on. The byte is 0 in every record written before the
  // program knew a second AMM, and 0 is DAMM v2's, so those read right.
  if (record.amm === AMM_DAMM_V2)
    return { amm: "damm", mint: record.mint, pool: record.pool };
  throw new UnknownAmmError(record.amm);
}
