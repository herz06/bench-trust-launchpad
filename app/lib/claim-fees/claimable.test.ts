/**
 * Bench's share of a position's fees: cases worked out by hand. No
 * network, no database:
 *   bun test app/lib/claim-fees
 */
import { describe, expect, test } from "bun:test";
import { benchShare } from "./claimable";

const U64_MAX = (1n << 64n) - 1n;

describe("benchShare", () => {
  /** The rent minimum of an account without data, as Bench's fee account is. */
  const RENT = 890_880n;

  test("half, rounded down: the odd lamport is the owner's", () => {
    // Bench's fee account holds its rent minimum, as after `set_treasury`.
    const shares: Array<[fees: bigint, share: bigint]> = [
      [0n, 0n],
      [1n, 0n],
      [2n, 1n],
      [3n, 1n],
      [4n, 2n],
      [5n, 2n],
      [11_999_999n, 5_999_999n],
      [12_000_000n, 6_000_000n],
      [U64_MAX, U64_MAX / 2n],
    ];
    for (const [fees, share] of shares) {
      expect(benchShare(fees, RENT, RENT)).toBe(share);
      // The owner's part is as much as Bench's, or one lamport more.
      const owners = fees - share;
      expect(owners === share || owners === share + 1n).toBe(true);
    }
    // More than the minimum in the account changes nothing.
    expect(benchShare(5n, RENT + 1n, RENT)).toBe(2n);
    expect(benchShare(5n, U64_MAX, RENT)).toBe(2n);
  });

  test("nothing if the half leaves Bench's account below its rent minimum", () => {
    // An empty account: the half itself must reach the minimum.
    expect(benchShare(2n * RENT - 2n, 0n, RENT)).toBe(0n);
    expect(benchShare(2n * RENT - 1n, 0n, RENT)).toBe(0n);
    expect(benchShare(2n * RENT, 0n, RENT)).toBe(RENT);
    expect(benchShare(2n * RENT + 1n, 0n, RENT)).toBe(RENT);
    expect(benchShare(2n * RENT + 2n, 0n, RENT)).toBe(RENT + 1n);
    // An account 10 lamports short of it: a half of 9 is refused, halves of
    // 10 and 11 are paid.
    expect(benchShare(18n, RENT - 10n, RENT)).toBe(0n);
    expect(benchShare(19n, RENT - 10n, RENT)).toBe(0n);
    expect(benchShare(20n, RENT - 10n, RENT)).toBe(10n);
    expect(benchShare(21n, RENT - 10n, RENT)).toBe(10n);
    expect(benchShare(22n, RENT - 10n, RENT)).toBe(11n);
    // One lamport short: one lamport of fees has no half to bring it there.
    expect(benchShare(1n, RENT - 1n, RENT)).toBe(0n);
    expect(benchShare(2n, RENT - 1n, RENT)).toBe(1n);
  });
});
