import "server-only";
import type { Address } from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  type DlmmPool as DlmmPoolRecord,
  type LaunchRecord,
} from "../../generated/bench";
import { venueOf, type TokenVenue } from "../amm/venue";
import {
  dlmmPoolAccountsOf,
  type DlmmPoolAccounts,
} from "../dlmm/bench-addresses";
import { readDlmmPoolRecord, readLaunchRecord } from "./launch-chain";
import type { AccountReader } from "./token-chain";

/**
 * A live token as the server's readers of pulls, claims and collections
 * need it: its launch record, its venue (the AMM the record names), and on
 * DLMM Pro the token's DLMM Pro record with the pool's accounts it names,
 * which every DLMM Pro instruction of Bench's takes.
 */
export type LiveTokenVenue = {
  record: LaunchRecord;
  venue: TokenVenue;
  /** On DLMM Pro: the token's record and its pool's accounts. Null on DAMM v2. */
  dlmm: { record: DlmmPoolRecord; accounts: DlmmPoolAccounts } | null;
};

/**
 * `mint`'s venue, read at "confirmed": null while the token isn't live (no
 * launch record). Throws for a launch record that names an AMM this app has
 * no code for (app/lib/amm/venue.ts: UnknownAmmError), and for a token on
 * DLMM Pro whose DLMM Pro record is missing or names another pool or
 * position than its launch record: the program wrote both, so that is no
 * token Bench reads. Its errors name no address.
 */
export async function readTokenVenue(
  reader: AccountReader,
  mint: Address,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<LiveTokenVenue | null> {
  const record = await readLaunchRecord(reader, mint, programAddress);
  if (!record) return null;
  const venue = venueOf(record);
  if (venue.amm === "damm") return { record, venue, dlmm: null };
  const dlmm = await readDlmmPoolRecord(reader, mint, programAddress);
  if (!dlmm || dlmm.pool !== record.pool || dlmm.position !== record.position)
    throw new Error(
      "The token's DLMM Pro record isn't the one its launch record names"
    );
  return {
    record,
    venue,
    dlmm: { record: dlmm, accounts: await dlmmPoolAccountsOf(dlmm) },
  };
}
