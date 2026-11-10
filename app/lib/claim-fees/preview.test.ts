import { describe, expect, test } from "bun:test";
import type { DammPool, DammPosition } from "../damm-pool";
import {
  CLAIM_MIN_PAYOUT_LAMPORTS,
  claimRefusal,
  previewFees,
  walletCanTake,
} from "./preview";

/** The rent minimum of an account without data, as on devnet and mainnet on 2026-11-10. */
const RENT = 650_240n;

/**
 * A pool and a position that owes exactly `lamports`: all of it pending
 * already, so the pool's counter and the position's checkpoint are equal.
 */
function owing(lamports: bigint): { pool: DammPool; position: DammPosition } {
  return {
    pool: { feeAPerLiquidity: 0n, feeBPerLiquidity: 7n } as DammPool,
    position: {
      feeAPerTokenCheckpoint: 0n,
      feeBPerTokenCheckpoint: 7n,
      feeAPending: 0n,
      feeBPending: lamports,
      unlockedLiquidity: 1_000n,
      vestedLiquidity: 0n,
      permanentLockedLiquidity: 10n,
    } as DammPosition,
  };
}

const preview = (
  fees: bigint,
  saleVaultLamports = RENT,
  benchFeesLamports = RENT
) =>
  previewFees({
    ...owing(fees),
    saleVaultLamports,
    benchFeesLamports,
    rentMinimum: RENT,
  });

describe("previewFees", () => {
  test("splits the position's fees in half, the odd lamport to the owner", () => {
    expect(preview(12_000_000n)).toEqual({
      fees: 12_000_000n,
      bench: 6_000_000n,
      waiting: 0n,
      owner: 6_000_000n,
    });
    expect(preview(12_000_001n)).toEqual({
      fees: 12_000_001n,
      bench: 6_000_000n,
      waiting: 0n,
      owner: 6_000_001n,
    });
    expect(preview(1n)).toEqual({
      fees: 1n,
      bench: 0n,
      waiting: 0n,
      owner: 1n,
    });
  });

  test("nothing owed and nothing waiting is nothing for anyone", () => {
    expect(preview(0n)).toEqual({
      fees: 0n,
      bench: 0n,
      waiting: 0n,
      owner: 0n,
    });
  });

  test("what waits in the SOL vault above its rent minimum is the owner's", () => {
    // After a collection: the owner's half of earlier fees waits there.
    expect(preview(0n, RENT + 5_000_000n)).toEqual({
      fees: 0n,
      bench: 0n,
      waiting: 5_000_000n,
      owner: 5_000_000n,
    });
    // With newer fees on top: Bench gets half of those only.
    expect(preview(2_000_000n, RENT + 5_000_000n)).toEqual({
      fees: 2_000_000n,
      bench: 1_000_000n,
      waiting: 5_000_000n,
      owner: 6_000_000n,
    });
  });

  test("a SOL vault at or below its rent minimum holds nothing for the owner", () => {
    expect(preview(10n, RENT).waiting).toBe(0n);
    expect(preview(10n, RENT - 1n).waiting).toBe(0n);
    expect(preview(10n, 0n).waiting).toBe(0n);
  });

  test("without a fee account, a half below the rent minimum is the owner's", () => {
    // No treasury was ever set: the account doesn't exist.
    expect(preview(12_000n, RENT, 0n)).toEqual({
      fees: 12_000n,
      bench: 0n,
      waiting: 0n,
      owner: 12_000n,
    });
    // A half that reaches the minimum creates it.
    expect(preview(2n * RENT, RENT, 0n)).toEqual({
      fees: 2n * RENT,
      bench: RENT,
      waiting: 0n,
      owner: RENT,
    });
  });
});

describe("walletCanTake", () => {
  test("an empty wallet takes a payout only from the rent minimum on", () => {
    expect(walletCanTake(RENT - 1n, 0n, RENT)).toBe(false);
    expect(walletCanTake(RENT, 0n, RENT)).toBe(true);
    expect(walletCanTake(RENT + 1n, 0n, RENT)).toBe(true);
  });

  test("a wallet that holds SOL takes any payout", () => {
    expect(walletCanTake(1n, RENT, RENT)).toBe(true);
    expect(walletCanTake(1n, 5n * RENT, RENT)).toBe(true);
  });

  test("what the wallet holds counts towards the minimum", () => {
    expect(walletCanTake(100n, RENT - 100n, RENT)).toBe(true);
    expect(walletCanTake(100n, RENT - 101n, RENT)).toBe(false);
  });
});

describe("claimRefusal", () => {
  test("nothing to pay is refused first, whatever the wallet holds", () => {
    expect(claimRefusal(0n, 0n, RENT)).toBe("nothing_to_claim");
    expect(claimRefusal(0n, 5n * RENT, RENT)).toBe("nothing_to_claim");
  });

  test("a payout that leaves the wallet below its rent minimum is refused, also above Bench's minimum", () => {
    expect(claimRefusal(RENT - 1n, 0n, RENT)).toBe("owner_below_rent");
    expect(claimRefusal(1n, 0n, RENT)).toBe("owner_below_rent");
    expect(claimRefusal(RENT, 0n, RENT)).toBeNull();
  });

  test("a payout below the fee Bench pays for a claim is refused, exactly that fee isn't", () => {
    expect(CLAIM_MIN_PAYOUT_LAMPORTS).toBe(10_000n);
    expect(claimRefusal(9_999n, RENT, RENT)).toBe("below_minimum");
    expect(claimRefusal(1n, RENT, RENT)).toBe("below_minimum");
    expect(claimRefusal(10_000n, RENT, RENT)).toBeNull();
  });
});
