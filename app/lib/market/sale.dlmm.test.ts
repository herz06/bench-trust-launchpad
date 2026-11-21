/**
 * What a trusted sale projects while new launches go to Meteora DLMM Pro
 * (sale.ts: projectedOpening with a tick spacing, saleStartingMarketCap),
 * held against the launches Bench's program made on mainnet's DLMM Pro
 * build (anchor/programs/bench/tests/fixtures/dlmm.vectors.json: the trusted
 * sale's lamports, the tokens its buy bought, and where the pool stood right
 * after). DAMM v2's projection is sale.test.ts's, and stays what it was.
 */
import { describe, expect, test } from "bun:test";
import record from "../../../anchor/programs/bench/tests/fixtures/dlmm.vectors.json";
import { dlmmLaunchTemplate } from "../dlmm/launch-template";
import { TOTAL_SUPPLY } from "../launch-template";
import { tokenMarketCapLamports } from "./numbers";
import { projectedOpening, saleStartingMarketCap } from "./sale";

const SOL = 1_000_000_000n;
/** The record's launches were made at 100 SOL (dlmm_vectors.rs: open_launches_at_100_sol), in pools of tick spacing 32. */
const M0 = 100n * SOL;
const SPACING = record.template.tickSpacing;

describe("what a launch on DLMM Pro would open at", () => {
  test("every launch the real program made: exactly the tokens its trusted sale bought, and the market cap where it left the pool", () => {
    expect(SPACING).toBe(32);
    for (const launch of record.launches) {
      const presale = BigInt(launch.presaleLamports);
      expect({
        presale,
        ...projectedOpening(M0, presale, SPACING),
      }).toEqual({
        presale,
        marketCapLamports: tokenMarketCapLamports(
          BigInt(launch.after.sqrtPrice)
        ),
        tokens: BigInt(launch.tokensBought),
      });
    }
    // From the smallest deposit to 10,000 SOL.
    expect(record.launches.map((launch) => launch.presaleLamports)).toContain(
      "1000000"
    );
    expect(record.launches.map((launch) => launch.presaleLamports)).toContain(
      "10000000000000"
    );
  });

  test("the start a sale shows is where a token really starts there: 100.017 SOL for 100 SOL at tick spacing 32", () => {
    expect(saleStartingMarketCap(M0, SPACING)).toBe(100_017_488_818n);
    // The floor's own market cap, the record's floor price times the supply.
    const floor = BigInt(record.template.floorSqrtPrice);
    expect(saleStartingMarketCap(M0, SPACING)).toBe(
      (floor * floor * TOTAL_SUPPLY) >> 128n
    );
    // Spacing 64, which the tests of 2026-11-19 and 20 used: 99.698 SOL,
    // a floor one tick of 32 lower (docs/dlmm-pro.md, section 2, item 1).
    expect(saleStartingMarketCap(M0, 64)).toBe(99_697_960_348n);
    expect(dlmmLaunchTemplate(M0, 64).floorTick).toBe(
      record.template.floorTick - 32
    );
  });

  test("with nothing committed, or too little to leave anything after the fee, the launch opens at that start, and buys nothing", () => {
    for (const committed of [0n, 1n])
      expect(projectedOpening(M0, committed, SPACING)).toEqual({
        marketCapLamports: 100_017_488_818n,
        tokens: 0n,
      });
    // The sale's 1.5% fee is rounded up: of 66 lamports it takes 1, and 65
    // reach the pool.
    expect(projectedOpening(M0, 66n, SPACING).tokens).toBeGreaterThan(0n);
  });

  test("more committed: never a lower opening, never fewer tokens, never the whole supply", () => {
    let last = projectedOpening(M0, 0n, SPACING);
    for (let exponent = 0n; exponent <= 30n; exponent++) {
      const committed = 3n ** exponent;
      const next = projectedOpening(M0, committed, SPACING);
      expect(next.marketCapLamports >= last.marketCapLamports).toBe(true);
      expect(next.tokens >= last.tokens).toBe(true);
      expect(next.tokens < TOTAL_SUPPLY).toBe(true);
      last = next;
    }
    // 3^30 lamports, about 205,891 SOL, buy all but 0.05% of the supply.
    expect(last.marketCapLamports > 1_000_000n * M0).toBe(true);
    expect(last.tokens > (TOTAL_SUPPLY * 9_995n) / 10_000n).toBe(true);
  });

  test("without a tick spacing: DAMM v2's projection and M0 itself, as before DLMM Pro", () => {
    for (const committed of [0n, 1n, 1_000_000n, SOL, 7n * SOL, 10_000n * SOL])
      expect(projectedOpening(M0, committed, null)).toEqual(
        projectedOpening(M0, committed)
      );
    expect(saleStartingMarketCap(M0)).toBe(M0);
    expect(saleStartingMarketCap(M0, null)).toBe(M0);
    // And the two curves are two: the same sale opens elsewhere on each.
    expect(projectedOpening(M0, SOL, SPACING)).not.toEqual(
      projectedOpening(M0, SOL)
    );
  });

  test("no projection for a tick spacing or a starting market cap no DLMM Pro template can have, or for an amount that is none", () => {
    for (const spacing of [0, -32, 1.5, 4_097])
      expect(() => projectedOpening(M0, SOL, spacing)).toThrow();
    for (const m0 of [0n, -SOL, 1n << 64n, 98_240n * SOL])
      expect(() => projectedOpening(m0, SOL, SPACING)).toThrow();
    expect(() => projectedOpening(M0, -1n, SPACING)).toThrow(
      "An amount can't be negative"
    );
    expect(() => saleStartingMarketCap(M0, 0)).toThrow();
  });
});
