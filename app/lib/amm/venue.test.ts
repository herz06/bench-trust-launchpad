/**
 * A token's venue (venue.ts): the AMM its pool is on, from its launch
 * record. No network:
 *   bun test --conditions=react-server app/lib/amm/venue.test.ts
 */
import { describe, expect, test } from "bun:test";
import { address } from "@solana/kit";
import { AMM_DAMM_V2, AMM_DLMM_PRO } from "../../generated/bench";
import {
  UnknownAmmError,
  venueOf,
  type AmmKind,
  type TokenVenue,
} from "./venue";

/** TT 10 on devnet and its pool; and an address standing in for the position a record names. */
const MINT = address("9wvkEK7qnaD9KccWaqdoQKQW89yQieHHEHXBaaFFKpy");
const POOL = address("HtYzBg2aRvJK6DH51EJ45D37qCfQF8RhAT8K72rMNDkC");
const POSITION = address("4nABwQYpYiMWdcazU4PRrVRdL39vfPNpHcddQ7aXztin");

describe("a token's venue, from its launch record", () => {
  test("the record's mint and pool, on the AMM its byte names: DAMM v2 for 0", () => {
    expect(AMM_DAMM_V2).toBe(0);
    expect(venueOf({ mint: MINT, pool: POOL, amm: AMM_DAMM_V2 })).toEqual({
      amm: "damm",
      mint: MINT,
      pool: POOL,
    });
  });

  test("whatever else the record holds changes nothing, and none of it is carried along", () => {
    // More of a launch record than the venue reads: two pulls, the last
    // one's time, and what the launch bought, say.
    const record = {
      mint: MINT,
      pool: POOL,
      amm: AMM_DLMM_PRO,
      position: POSITION,
      pulls: 2,
      lastPullAt: 1_800_000_900n,
      tokensBought: 204_796_933_639n,
    };
    const venue: TokenVenue = venueOf(record);
    expect(venue).toEqual({ amm: "dlmm", mint: MINT, pool: POOL });
    expect(Object.keys(venue).sort()).toEqual(["amm", "mint", "pool"]);
  });

  test("DLMM Pro for 1: the record's mint and pool, nothing more", () => {
    expect(AMM_DLMM_PRO).toBe(1);
    const venue: TokenVenue = venueOf({
      mint: MINT,
      pool: POOL,
      amm: AMM_DLMM_PRO,
      position: POSITION,
    } as Parameters<typeof venueOf>[0]);
    expect(venue).toEqual({ amm: "dlmm", mint: MINT, pool: POOL });
  });

  test("an AMM the app has no code for is no venue: never read as another AMM's", () => {
    // Bytes the program never writes.
    for (const amm of [2, 3, 255]) {
      let thrown: unknown = null;
      try {
        venueOf({ mint: MINT, pool: POOL, amm });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(UnknownAmmError);
      expect((thrown as UnknownAmmError).amm).toBe(amm);
    }
  });

  test("the AMMs there are: DAMM v2 and DLMM Pro", () => {
    // Every kind has to be named here: a third AMM's doesn't compile until
    // it is, which is the moment to test its venue too.
    const kinds: Record<AmmKind, true> = { damm: true, dlmm: true };
    expect(Object.keys(kinds)).toEqual(["damm", "dlmm"]);
  });
});
