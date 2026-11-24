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
  findDlmmLaunchPoolAddress,
  findDlmmLaunchPoolAddresses,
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
  DLMM_PRO_PROGRAM_ADDRESS,
} from "./program";
import { VECTORS, key } from "./test-pools";

const { addresses } = VECTORS;

/** Whether `a` sorts before `b`, as bytes. */
const before = (a: string, b: string) => {
  const [x, y] = [a, b].map((mint) => getAddressEncoder().encode(key(mint)));
  const first = x.findIndex((byte, i) => byte !== y[i]);
  return first !== -1 && x[first] < y[first];
};

describe("DLMM Pro's addresses", () => {
  test("the vectors hold mints on both sides of the other mint", () => {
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

  test("a token's pool through a config and what belongs to it, from its mint and the config", async () => {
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

  test("a pair's launch pool, whichever way round its mints are given", async () => {
    for (const vector of addresses.launchPoolSets)
      for (const [mintA, mintB] of [
        [vector.mintX, vector.mintY],
        [vector.mintY, vector.mintX],
      ])
        expect(
          (await findDlmmLaunchPoolAddress({
            mintA: key(mintA),
            mintB: key(mintB),
          })) as string
        ).toBe(vector.pool);
    // With wrapped SOL, the token's mint on both sides of it: every Bench
    // mint sorts before it, and a mint that sorts after it has the two
    // seeds the other way round. And pairs without wrapped SOL.
    const withWsol = addresses.launchPoolSets.filter(
      (vector) => vector.mintY === (WSOL_MINT_ADDRESS as string)
    );
    const sides = withWsol.map((vector) => before(vector.mintX, vector.mintY));
    expect(sides.filter((side) => side).length).toBeGreaterThanOrEqual(2);
    expect(sides.filter((side) => !side).length).toBeGreaterThanOrEqual(2);
    expect(withWsol.length).toBeLessThan(addresses.launchPoolSets.length);
  });

  test("a Bench token's launch pool and what belongs to it, from its mint alone", async () => {
    for (const vector of addresses.launchPoolSets.filter(
      (entry) => entry.mintY === (WSOL_MINT_ADDRESS as string)
    )) {
      const found = await findDlmmLaunchPoolAddresses({
        mint: key(vector.mintX),
      });
      expect(found as Record<string, string>).toEqual({
        pool: vector.pool,
        reserveX: vector.reserveX,
        reserveY: vector.reserveY,
        oracle: vector.oracle,
        bitmapExtension: vector.bitmapExtension,
      });
    }
  });

  test("the pools Bench's program creates are where the SDK's own call puts them", async () => {
    // The call the SDK's client builds for each planned pool
    // (pool.initializeLaunchPool) names the pool and what it creates with
    // it; all of it is derived here from the mint alone.
    for (const created of VECTORS.launchPools) {
      expect(before(created.mint, WSOL_MINT_ADDRESS)).toBe(true);
      const found = await findDlmmLaunchPoolAddresses({
        mint: key(created.mint),
      });
      expect(found as Record<string, string>).toEqual({
        pool: created.address,
        reserveX: created.reserveX,
        reserveY: created.reserveY,
        oracle: created.oracle,
        bitmapExtension: created.bitmapExtension,
      });
      const named = (name: string) =>
        created.instructionAccounts.find((account) => account.name === name)!
          .address;
      expect(named("pool")).toBe(found.pool);
      expect(named("reserve_x")).toBe(found.reserveX);
      expect(named("reserve_y")).toBe(found.reserveY);
      expect(named("oracle")).toBe(found.oracle);
      expect(named("pool_authority")).toBe(DLMM_POOL_AUTHORITY_ADDRESS);
      expect(named("event_authority")).toBe(DLMM_EVENT_AUTHORITY_ADDRESS);
      // The call leaves the bitmap extension out, which DLMM Pro's own
      // address says: the pool's own bitmap reaches the floor's tick array.
      expect(named("tick_array_bitmap_extension")).toBe(
        DLMM_PRO_PROGRAM_ADDRESS
      );
    }
    expect(VECTORS.launchPools.map((created) => created.tickSpacing)).toEqual([
      32, 64,
    ]);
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
