/**
 * DLMM Pro's addresses against Meteora's SDK: every address the SDK
 * derived for made-up keys (sdk-parity.vectors.json, written by
 * spike/scripts/22-dlmm-vectors.ts from helpers/pda.ts and findNftAccount)
 * is derived here to the same. No network:
 *   bun test --conditions=react-server app/lib/dlmm
 */
import { describe, expect, test } from "bun:test";
import { getAddressEncoder } from "@solana/kit";
import { WSOL_MINT_ADDRESS } from "../launch-addresses";
import {
  findDlmmBitmapExtensionAddress,
  findDlmmEventAuthorityAddress,
  findDlmmLimitOrderAddress,
  findDlmmNftAccountAddress,
  findDlmmOracleAddress,
  findDlmmPoolAddress,
  findDlmmPoolAddresses,
  findDlmmPoolAuthorityAddress,
  findDlmmPositionAddress,
  findDlmmReserveAddress,
  findDlmmTickArrayAddress,
} from "./addresses";
import {
  DLMM_EVENT_AUTHORITY_ADDRESS,
  DLMM_POOL_AUTHORITY_ADDRESS,
} from "./program";
import { VECTORS, key } from "./test-pools";

const { addresses } = VECTORS;

describe("DLMM Pro's addresses", () => {
  test("the vectors hold mints on both sides of the other mint", () => {
    /** Whether `a` sorts before `b`, as bytes. */
    const before = (a: string, b: string) => {
      const [x, y] = [a, b].map((mint) =>
        getAddressEncoder().encode(key(mint))
      );
      const first = x.findIndex((byte, i) => byte !== y[i]);
      return first !== -1 && x[first] < y[first];
    };
    const sides = addresses.sets.map((set) => before(set.mintX, set.mintY));
    expect(sides).toContain(true);
    expect(sides).toContain(false);
    // Wrapped SOL in most, and any two mints in the rest.
    const wsol = addresses.sets.filter(
      (set) => set.mintY === (WSOL_MINT_ADDRESS as string)
    );
    expect(wsol.length).toBeGreaterThanOrEqual(2);
    expect(wsol.length).toBeLessThan(addresses.sets.length);
  });

  test("a pool through a config, whichever way round its mints are given", async () => {
    for (const set of addresses.sets) {
      const config = key(set.config);
      expect(
        (await findDlmmPoolAddress({
          config,
          mintA: key(set.mintX),
          mintB: key(set.mintY),
        })) as string
      ).toBe(set.pool);
      expect(
        (await findDlmmPoolAddress({
          config,
          mintA: key(set.mintY),
          mintB: key(set.mintX),
        })) as string
      ).toBe(set.pool);
    }
  });

  test("a pool's reserves, oracle, bitmap extension and tick arrays", async () => {
    for (const set of addresses.sets) {
      const pool = key(set.pool);
      expect(
        (await findDlmmReserveAddress({ mint: key(set.mintX), pool })) as string
      ).toBe(set.reserveX);
      expect(
        (await findDlmmReserveAddress({ mint: key(set.mintY), pool })) as string
      ).toBe(set.reserveY);
      expect((await findDlmmOracleAddress(pool)) as string).toBe(set.oracle);
      expect((await findDlmmBitmapExtensionAddress(pool)) as string).toBe(
        set.bitmapExtension
      );
      for (const array of set.tickArrays)
        expect(
          `${array.index}: ${await findDlmmTickArrayAddress(pool, array.index)}`
        ).toBe(`${array.index}: ${array.address}`);
      // Below 0 and above, and both ends of the pool's bitmap.
      const indexes = set.tickArrays.map((array) => array.index);
      expect(indexes).toContain(-512);
      expect(indexes).toContain(-1);
      expect(indexes).toContain(0);
      expect(indexes).toContain(511);
    }
  });

  test("a position, a limit order and the account that holds the NFT of either", async () => {
    for (const set of addresses.sets) {
      const nftMint = key(set.nftMint);
      expect((await findDlmmPositionAddress(nftMint)) as string).toBe(
        set.position
      );
      expect((await findDlmmLimitOrderAddress(nftMint)) as string).toBe(
        set.limitOrder
      );
      expect(
        (await findDlmmNftAccountAddress({
          nftMint,
          owner: key(set.owner),
        })) as string
      ).toBe(set.nftAccount);
    }
  });

  test("the pool authority and the event authority, and the constants of both", async () => {
    expect((await findDlmmPoolAuthorityAddress()) as string).toBe(
      addresses.poolAuthority
    );
    expect(await findDlmmPoolAuthorityAddress()).toBe(
      DLMM_POOL_AUTHORITY_ADDRESS
    );
    // The SDK leaves this one to Anchor: it is the account in the swap the
    // SDK's client built.
    expect((await findDlmmEventAuthorityAddress()) as string).toBe(
      addresses.eventAuthority
    );
    expect(await findDlmmEventAuthorityAddress()).toBe(
      DLMM_EVENT_AUTHORITY_ADDRESS
    );
  });

  test("a Bench token's pool and what belongs to it, from its mint and the config", async () => {
    for (const set of addresses.sets.filter(
      (entry) => entry.mintY === (WSOL_MINT_ADDRESS as string)
    )) {
      const found = await findDlmmPoolAddresses({
        mint: key(set.mintX),
        config: key(set.config),
      });
      expect(found as Record<string, string>).toEqual({
        pool: set.pool,
        reserveX: set.reserveX,
        reserveY: set.reserveY,
        oracle: set.oracle,
        bitmapExtension: set.bitmapExtension,
      });
    }
  });

  test("the made-up Bench pools sit where their tick arrays and reserves are derived", async () => {
    for (const state of VECTORS.states.filter(
      (entry) => entry.name === "fresh"
    )) {
      const pool = key(state.address);
      const [floor, top] = state.sdk.buyTickArrays.split(" ").map(Number);
      expect((await findDlmmTickArrayAddress(pool, floor)) as string).toBe(
        state.floorTickArrayAddress
      );
      expect((await findDlmmTickArrayAddress(pool, top)) as string).toBe(
        state.topTickArrayAddress
      );
      expect((await findDlmmBitmapExtensionAddress(pool)) as string).toBe(
        state.bitmapExtensionAddress
      );
    }
  });
});
