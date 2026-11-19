/**
 * "Trusted with" held to the program, pull by pull. The Rust test
 * anchor/programs/bench/tests/pull_vectors.rs pulls in LiteSVM against
 * mainnet's DAMM v2 build and records, for each pull, the pool and Bench's
 * position just before it, the tokens in the token's vault, whether a
 * restart was owed, and what the pull then took out of the pool for the
 * owner. `trustedWithLamports` must say exactly that, to the lamport, and
 * the drop it works out must sell the same tokens and end where the pull
 * did: at the minimum (and restarted) or above it.
 * No network:
 *   bun test --conditions=react-server app/lib/market/trusted-with.vectors.test.ts
 */
import { describe, expect, test } from "bun:test";
import { getBase64Encoder } from "@solana/kit";
import golden from "../../../anchor/programs/bench/tests/fixtures/pull.vectors.json";
import { decodeDammPool, decodeDammPosition } from "../damm-pool";
import { liquidityAmounts, quoteSellDown } from "../trade/quote";
import { trustedWithLamports } from "./numbers";

type Vector = {
  scenario: string;
  note: string;
  pool: string;
  position: string;
  vaultTokens: string;
  restartPending: boolean;
  pulled: boolean;
  error?: string;
  liquidityLamports: string;
  tokensSold: string;
  restartAfter: boolean;
};

const vectors = golden.vectors as Vector[];
const bytes = (base64: string) =>
  new Uint8Array(getBase64Encoder().encode(base64));

describe("'trusted with' is what the program's pull took out of the pool", () => {
  test("the vectors hold pulls alone in their pool, into outsiders, at the drop's cap, at the minimum and refused", () => {
    expect(vectors.length >= 20).toBe(true);
    const landed = vectors.filter((vector) => vector.pulled);
    // Drops that reached the minimum and ones a big outsider stopped.
    expect(landed.some((vector) => vector.restartAfter)).toBe(true);
    expect(landed.some((vector) => !vector.restartAfter)).toBe(true);
    // A pull that took nothing, and a pull the program refused.
    expect(landed.some((vector) => vector.liquidityLamports === "0")).toBe(
      true
    );
    expect(vectors.some((vector) => !vector.pulled)).toBe(true);
  });

  for (const vector of vectors)
    test(`${vector.scenario}: ${vector.note}`, () => {
      const pool = decodeDammPool(bytes(vector.pool));
      const position = decodeDammPosition(bytes(vector.position));
      const vaultTokens = BigInt(vector.vaultTokens);
      expect(
        trustedWithLamports({
          pool,
          position,
          vaultTokens,
          restartPending: vector.restartPending,
        })
      ).toBe(BigInt(vector.liquidityLamports));
      if (!vector.pulled) {
        // Refused, so nothing to take.
        expect(vector.error).toBeDefined();
        expect(vector.liquidityLamports).toBe("0");
        return;
      }
      // The drop sold what the program's did and ended where it did.
      const unlocked = position.unlockedLiquidity;
      const removed = liquidityAmounts(pool, unlocked);
      const drop = quoteSellDown(
        { ...pool, liquidity: pool.liquidity - unlocked },
        (vaultTokens + removed.tokens) / 2n
      );
      expect(drop?.tokensSold ?? 0n).toBe(BigInt(vector.tokensSold));
      expect(
        pool.sqrtPrice === pool.sqrtMinPrice || (drop?.reachesMinimum ?? false)
      ).toBe(vector.restartAfter);
    });
});
