/**
 * A position's unclaimed fees and Bench's share of them: cases worked out by
 * hand, and real pool and position accounts against the numbers of Meteora's
 * SDK (claimable.vectors.json, written by spike/scripts/18-check-claim.ts),
 * so the app and the SDK get exactly the same. No network, no database:
 *   bun test app/lib/claim-fees
 */
import { describe, expect, test } from "bun:test";
import { address, getBase64Encoder } from "@solana/kit";
import idl from "../../../anchor/idls/cp_amm.json";
import {
  DAMM_POOL_SIZE,
  DAMM_POSITION_SIZE,
  decodeDammPool,
  decodeDammPosition,
  type DammPool,
  type DammPosition,
} from "../damm-pool";
import { benchShare, unclaimedFees } from "./claimable";
import golden from "./claimable.vectors.json";

/** The counters' scale: a growth of `Q` is one lamport per unit of liquidity. */
const Q = 1n << 128n;
const U64_MAX = (1n << 64n) - 1n;
const U256 = 1n << 256n;

/** An account of `size` bytes with `account`'s discriminator and nothing else. */
function blank(account: "Pool" | "Position", size: number): Uint8Array {
  const data = new Uint8Array(size);
  data.set(idl.accounts.find((entry) => entry.name === account)!.discriminator);
  return data;
}

/** A pool whose counters stand at `a` (the token) and `b` (SOL). */
const poolAt = (a: bigint, b: bigint): DammPool => ({
  ...decodeDammPool(blank("Pool", DAMM_POOL_SIZE)),
  feeAPerLiquidity: a,
  feeBPerLiquidity: b,
});

/** A position with nothing in it but what a case sets. */
const positionWith = (set: Partial<DammPosition>): DammPosition => ({
  ...decodeDammPosition(blank("Position", DAMM_POSITION_SIZE)),
  ...set,
});

describe("unclaimedFees", () => {
  test("without growth since the checkpoint, only the pending fees", () => {
    const fees = unclaimedFees(
      poolAt(9n * Q, 7n * Q),
      positionWith({
        feeAPerTokenCheckpoint: 9n * Q,
        feeBPerTokenCheckpoint: 7n * Q,
        feeAPending: 5n,
        feeBPending: 11n,
        unlockedLiquidity: 1_000n,
      })
    );
    expect(fees).toEqual({ tokens: 5n, lamports: 11n });
  });

  test("the liquidity earns the growth of the pool's counters", () => {
    // 1,000 units of liquidity. Since the checkpoint the SOL counter grew by
    // 3 lamports a unit (7 to 10), the token's by 2 base units (0 to 2).
    const position = positionWith({
      feeBPerTokenCheckpoint: 7n * Q,
      unlockedLiquidity: 1_000n,
    });
    expect(unclaimedFees(poolAt(2n * Q, 10n * Q), position)).toEqual({
      tokens: 2_000n,
      lamports: 3_000n,
    });
    // What was earned comes on top of what is pending.
    expect(
      unclaimedFees(poolAt(2n * Q, 10n * Q), {
        ...position,
        feeAPending: 5n,
        feeBPending: 11n,
      })
    ).toEqual({ tokens: 2_005n, lamports: 3_011n });
  });

  test("what the liquidity earns is rounded down", () => {
    const ten = positionWith({ unlockedLiquidity: 10n });
    // A third of a lamport a unit, on 10 units: 3.33 lamports.
    expect(unclaimedFees(poolAt(0n, Q / 3n), ten).lamports).toBe(3n);
    // A hair under a lamport in all is nothing yet; a hair over it is one.
    expect(unclaimedFees(poolAt(0n, Q / 10n - 1n), ten).lamports).toBe(0n);
    expect(unclaimedFees(poolAt(0n, Q / 10n + 1n), ten).lamports).toBe(1n);
  });

  test("a buy's fee, with the liquidity of a launch", () => {
    // The liquidity of a launch at 50 SOL, and its anchor (1e-4 of it).
    const liquidity = 18_902_287_831_770_629_596_802_439_841_552n;
    const anchor = 1_890_228_783_177_062_959_680_243_984n;
    // A buy of 1 SOL at 1.5% pays 15,000,000 lamports, 12,000,000 of them
    // to the positions: the pool adds floor(12,000,000 * 2^128 / liquidity)
    // to its counter.
    const pool = poolAt(0n, 216_026_146_643_898n);
    // The position that holds all the liquidity gets the fee back, less a
    // lamport of rounding.
    expect(
      unclaimedFees(
        pool,
        positionWith({
          unlockedLiquidity: liquidity - anchor,
          permanentLockedLiquidity: anchor,
        })
      )
    ).toEqual({ tokens: 0n, lamports: 11_999_999n });
    // Its liquidity is added up before anything is rounded: the two parts on
    // their own would earn a lamport less together.
    expect(
      unclaimedFees(
        pool,
        positionWith({ unlockedLiquidity: liquidity - anchor })
      ).lamports
    ).toBe(11_998_799n);
    expect(
      unclaimedFees(pool, positionWith({ permanentLockedLiquidity: anchor }))
        .lamports
    ).toBe(1_199n);
  });

  test("unlocked, vested and locked liquidity all earn", () => {
    // 1 base unit and 2 lamports a unit of liquidity.
    const pool = poolAt(Q, 2n * Q);
    expect(
      unclaimedFees(pool, positionWith({ unlockedLiquidity: 100n }))
    ).toEqual({ tokens: 100n, lamports: 200n });
    expect(unclaimedFees(pool, positionWith({ vestedLiquidity: 20n }))).toEqual(
      { tokens: 20n, lamports: 40n }
    );
    expect(
      unclaimedFees(pool, positionWith({ permanentLockedLiquidity: 3n }))
    ).toEqual({ tokens: 3n, lamports: 6n });
    expect(
      unclaimedFees(
        pool,
        positionWith({
          unlockedLiquidity: 100n,
          vestedLiquidity: 20n,
          permanentLockedLiquidity: 3n,
        })
      )
    ).toEqual({ tokens: 123n, lamports: 246n });
  });

  test("without liquidity nothing is earned", () => {
    const pool = poolAt(1_000n * Q, 1_000n * Q);
    expect(unclaimedFees(pool, positionWith({}))).toEqual({
      tokens: 0n,
      lamports: 0n,
    });
    expect(
      unclaimedFees(pool, positionWith({ feeAPending: 5n, feeBPending: 11n }))
    ).toEqual({ tokens: 5n, lamports: 11n });
  });

  test("a checkpoint above the pool's counter: the growth wraps around", () => {
    // The SOL counter went from 2 * 2^128 below 2^256, past it, to 2^128: 3
    // lamports a unit. The token's went from 2^128 below 2^256 to 0: 1 base
    // unit a unit.
    expect(
      unclaimedFees(
        poolAt(0n, Q),
        positionWith({
          feeAPerTokenCheckpoint: U256 - Q,
          feeBPerTokenCheckpoint: U256 - 2n * Q,
          feeBPending: 11n,
          unlockedLiquidity: 100n,
        })
      )
    ).toEqual({ tokens: 100n, lamports: 311n });
    // From 2^255 to 0 is a growth of 2^255, the counter's top bit: on one
    // unit of liquidity already more than a u64 holds.
    expect(
      unclaimedFees(
        poolAt(0n, 0n),
        positionWith({
          feeBPerTokenCheckpoint: 1n << 255n,
          unlockedLiquidity: 1n,
        })
      ).lamports
    ).toBe(U64_MAX);
    // From the largest value to 0 is a growth of 1: nothing on 100 units.
    expect(
      unclaimedFees(
        poolAt(0n, 0n),
        positionWith({
          feeBPerTokenCheckpoint: U256 - 1n,
          unlockedLiquidity: 100n,
        })
      ).lamports
    ).toBe(0n);
  });

  test("each amount stops at the largest u64", () => {
    // One lamport a unit of liquidity.
    const pool = poolAt(0n, Q);
    // What the liquidity earned: 2^64 - 1 lamports fit, 2^64 + 5 don't.
    expect(
      unclaimedFees(pool, positionWith({ unlockedLiquidity: U64_MAX })).lamports
    ).toBe(U64_MAX);
    expect(
      unclaimedFees(pool, positionWith({ unlockedLiquidity: U64_MAX + 6n }))
        .lamports
    ).toBe(U64_MAX);
    // Pending and earned together, with pending fees 3 lamports short of the
    // largest u64.
    const short = (liquidity: bigint) =>
      positionWith({ feeBPending: U64_MAX - 3n, unlockedLiquidity: liquidity });
    expect(unclaimedFees(pool, short(2n)).lamports).toBe(U64_MAX - 1n);
    expect(unclaimedFees(pool, short(3n)).lamports).toBe(U64_MAX);
    expect(unclaimedFees(pool, short(4n)).lamports).toBe(U64_MAX);
    expect(unclaimedFees(pool, short(U64_MAX + 6n)).lamports).toBe(U64_MAX);
    // A checkpoint one above the counter is a growth of almost 2^256: the
    // cap again, for the token and for SOL, each on its own.
    expect(
      unclaimedFees(
        poolAt(5n, 5n),
        positionWith({ feeAPerTokenCheckpoint: 6n, unlockedLiquidity: 1n })
      )
    ).toEqual({ tokens: U64_MAX, lamports: 0n });
    expect(
      unclaimedFees(
        poolAt(5n, 5n),
        positionWith({ feeBPerTokenCheckpoint: 6n, unlockedLiquidity: 1n })
      )
    ).toEqual({ tokens: 0n, lamports: U64_MAX });
  });
});

describe("unclaimedFees, against Meteora's SDK", () => {
  test("there are vectors", () => {
    expect(golden.vectors.length).toBeGreaterThan(0);
  });

  for (const vector of golden.vectors)
    test(`position ${vector.position} at slot ${vector.slot}`, () => {
      const bytes = (base64: string) =>
        new Uint8Array(getBase64Encoder().encode(base64));
      const pool = decodeDammPool(bytes(vector.poolData));
      const position = decodeDammPosition(bytes(vector.positionData));
      // The two accounts belong together, and to the vector's mint.
      expect(position.pool).toBe(address(vector.pool));
      expect(pool.tokenAMint).toBe(address(vector.mint));
      expect(unclaimedFees(pool, position)).toEqual({
        tokens: BigInt(vector.feeTokenA),
        lamports: BigInt(vector.feeTokenB),
      });
    });
});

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
