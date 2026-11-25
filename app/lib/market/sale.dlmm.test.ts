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
import {
  dlmmLaunchTemplate,
  dlmmOpeningSqrtPrice,
  dlmmPresaleTokens,
} from "../dlmm/launch-template";
import { VECTORS } from "../dlmm/test-pools";
import { presaleFee, TOTAL_SUPPLY } from "../launch-template";
import { tokenMarketCapLamports } from "./numbers";
import { projectedOpening, saleStartingMarketCap } from "./sale";
import { supplyShareLabel } from "./token-page";

const SOL = 1_000_000_000n;
/** The record's launches were made at 100 SOL (dlmm_vectors.rs: open_launches_at_100_sol), in pools of tick spacing 32. */
const M0 = 100n * SOL;
const SPACING = record.template.tickSpacing;
/** Where a token starts there: the floor's market cap, 100.017488818 SOL. */
const START = 100_017_488_818n;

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

  test("the template's own numbers, for every template Meteora's SDK worked out: the tokens the sale buys, and the market cap at the price after that buy", () => {
    let some = 0;
    for (const vector of VECTORS.templates) {
      const m0 = BigInt(vector.startingMarketCap);
      const template = dlmmLaunchTemplate(m0, vector.tickSpacing);
      // The template is the SDK's: its floor, and the liquidity that holds
      // the whole supply from there.
      expect([template.floorSqrtPrice, template.launchLiquidity]).toEqual([
        BigInt(vector.floorSqrtPrice),
        BigInt(vector.launchLiquidity),
      ]);
      // With nothing committed: the floor's market cap itself, no tokens.
      expect(projectedOpening(m0, 0n, vector.tickSpacing)).toEqual({
        marketCapLamports: BigInt(vector.snappedStartingMarketCap),
        tokens: 0n,
      });
      for (const committed of [
        1_000_000n,
        20_000_000n,
        SOL,
        2n * SOL,
        123_456_789_012n,
        10_000n * SOL,
      ]) {
        expect(projectedOpening(m0, committed, vector.tickSpacing)).toEqual({
          tokens: dlmmPresaleTokens(template, committed),
          marketCapLamports: tokenMarketCapLamports(
            dlmmOpeningSqrtPrice(template, committed)
          ),
        });
        some++;
      }
    }
    expect(some).toBeGreaterThan(100);
  });

  test("a sale the fee leaves nothing of opens at the start too; from the first lamport that reaches the pool it opens above", () => {
    // 1.5% of one lamport, rounded up, is the lamport.
    expect(presaleFee(1n)).toBe(1n);
    expect(projectedOpening(M0, 1n, SPACING)).toEqual({
      marketCapLamports: START,
      tokens: 0n,
    });
    expect(presaleFee(2n)).toBe(1n);
    const first = projectedOpening(M0, 2n, SPACING);
    expect(first.marketCapLamports > START).toBe(true);
    expect(first.tokens > 0n).toBe(true);
    // The least a sale can hold: one deposit of the 0.001 SOL minimum, as
    // the real program launched it (launches[0]).
    expect(record.launches[0].presaleLamports).toBe("1000000");
    expect(projectedOpening(M0, 1_000_000n, SPACING)).toEqual({
      marketCapLamports: 100_019_458_828n,
      tokens: 206_811_793n,
    });
  });

  test("it follows the docs' curve from the floor's market cap M: (M + S)^2 / M and S / (M + S), with S what reaches the pool after the 1.5% fee", () => {
    expect(saleStartingMarketCap(M0, SPACING)).toBe(START);
    const off = (a: bigint, b: bigint) => (a > b ? a - b : b - a);
    for (const committed of [
      2n,
      SOL / 100n,
      SOL,
      2n * SOL,
      50n * SOL,
      500n * SOL,
      10_000n * SOL,
    ]) {
      const net = committed - presaleFee(committed);
      const { marketCapLamports, tokens } = projectedOpening(
        M0,
        committed,
        SPACING
      );
      const curveCap = ((START + net) * (START + net)) / START;
      const curveTokens = (TOTAL_SUPPLY * net) / (START + net);
      // Within one part in 10^10 of the formulas, on either side: the
      // floor's price is a rounded square root and its market cap is
      // rounded down too, which near the start can put the projection a
      // lamport or a few base units on the other side of the curve. The
      // range has a top, the top of DLMM Pro's grid, which further up
      // gives a hair more tokens and a hair less market cap.
      expect(off(marketCapLamports, curveCap) * 10n ** 10n <= curveCap).toBe(
        true
      );
      expect(off(tokens, curveTokens) * 10n ** 10n <= curveTokens).toBe(true);
    }
    // 317 base units more than the curve on a 10,000 SOL sale.
    const large = 10_000n * SOL - presaleFee(10_000n * SOL);
    expect(
      projectedOpening(M0, 10_000n * SOL, SPACING).tokens -
        (TOTAL_SUPPLY * large) / (START + large)
    ).toBe(317n);
    // A sale as large as the starting market cap, before the fee: just
    // under four times the start, and just under half the supply.
    const doubled = projectedOpening(M0, 100n * SOL, SPACING);
    expect(doubled.marketCapLamports).toBe(394_023_023_690n);
    expect(doubled.tokens).toBe(10_419_736_882_255n);
    expect(supplyShareLabel(doubled.tokens.toString())).toBe("49.61%");
    // A 2 SOL sale: 1.93% of the supply.
    expect(
      supplyShareLabel(
        projectedOpening(M0, 2n * SOL, SPACING).tokens.toString()
      )
    ).toBe("1.93%");
  });

  test("more committed: a higher opening and more tokens, never the whole supply", () => {
    let last = projectedOpening(M0, 0n, SPACING);
    for (const committed of [
      2n,
      1_000_000n,
      1_000_002n,
      SOL,
      10n * SOL,
      1_000n * SOL,
      1_000_000n * SOL,
    ]) {
      const next = projectedOpening(M0, committed, SPACING);
      expect(next.marketCapLamports > last.marketCapLamports).toBe(true);
      expect(next.tokens > last.tokens).toBe(true);
      expect(next.tokens < TOTAL_SUPPLY).toBe(true);
      last = next;
    }
    // Lamport by lamport it never falls: a lamport the fee's rounding
    // takes changes nothing, every other one raises both.
    let before = projectedOpening(M0, 999_900n, SPACING);
    for (let committed = 999_901n; committed <= 1_000_100n; committed++) {
      const next = projectedOpening(M0, committed, SPACING);
      expect(next.marketCapLamports >= before.marketCapLamports).toBe(true);
      expect(next.tokens >= before.tokens).toBe(true);
      before = next;
    }
    // 0.001 SOL and a lamport: the lamport is the fee's.
    expect(projectedOpening(M0, 1_000_001n, SPACING)).toEqual(
      projectedOpening(M0, 1_000_000n, SPACING)
    );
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
