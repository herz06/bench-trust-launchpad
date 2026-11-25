/**
 * A token's venue (venue.ts): its pool on DLMM Pro, from its launch record;
 * a retired token has none. No network:
 *   bun test --conditions=react-server app/lib/amm/venue.test.ts
 */
import { describe, expect, test } from "bun:test";
import { address } from "@solana/kit";
import { AMM_DLMM_PRO } from "../../generated/bench";
import { RetiredTokenError, venueOf, type TokenVenue } from "./venue";

/** TT 10 on devnet and its pool; and an address standing in for the position a record names. */
const MINT = address("9wvkEK7qnaD9KccWaqdoQKQW89yQieHHEHXBaaFFKpy");
const POOL = address("HtYzBg2aRvJK6DH51EJ45D37qCfQF8RhAT8K72rMNDkC");
const POSITION = address("4nABwQYpYiMWdcazU4PRrVRdL39vfPNpHcddQ7aXztin");

describe("a token's venue, from its launch record", () => {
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

  test("a record that doesn't name DLMM Pro is a retired token's: no venue, never read as DLMM Pro's", () => {
    // 0, the AMM Bench left, which devnet's retired tokens name; and bytes
    // the program never writes.
    for (const amm of [0, 2, 3, 255]) {
      let thrown: unknown = null;
      try {
        venueOf({ mint: MINT, pool: POOL, amm });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(RetiredTokenError);
      expect((thrown as RetiredTokenError).amm).toBe(amm);
      expect((thrown as RetiredTokenError).message).toContain("retired");
    }
  });
});
