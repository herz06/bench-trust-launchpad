/**
 * The fees a position can claim, against Meteora's SDK: positions of every
 * kind and the made-up Bench pools, each as account bytes with what the
 * SDK's own client said the position can claim
 * (position.getClaimableFees; sdk-parity.vectors.json, written by
 * spike/scripts/22-dlmm-vectors.ts). Then cases worked out by hand. No
 * network:
 *   bun test --conditions=react-server app/lib/dlmm
 */
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { propertyOptions } from "../property-testing";
import {
  decodeDlmmPositionArray,
  decodeDlmmTickArray,
  type DlmmPositionSlot,
  type DlmmTick,
} from "./accounts";
import {
  claimableFees,
  feeGrowthInside,
  pendingFees,
  type TickFeeGrowth,
} from "./claimable";
import { slotLiquidity } from "./pool";
import {
  BENCH_STATES,
  VECTORS,
  bytes,
  inputOf,
  poolNamed,
  stateNamed,
} from "./test-pools";

const U64_MAX = (1n << 64n) - 1n;
const U128 = 1n << 128n;
/** The counters' scale: a growth of `Q` is one lamport per unit of liquidity. */
const Q = 1n << 64n;

const growthOf = (tick: DlmmTick): TickFeeGrowth => ({
  tick: tick.tickId,
  liquidityGross: tick.liquidityGross,
  feeGrowthOutsideX: tick.feeGrowthOutsideX,
  feeGrowthOutsideY: tick.feeGrowthOutsideY,
});

/** A slot with nothing in it but what a case sets. */
const slotWith = (set: Partial<DlmmPositionSlot>): DlmmPositionSlot => ({
  unlockedLiquidity: 0n,
  permanentLockedLiquidity: 0n,
  vestingLiquidity: 0n,
  releasedVestingLiquidity: 0n,
  feeGrowthCheckpointX: 0n,
  feeGrowthCheckpointY: 0n,
  feePendingX: 0n,
  feePendingY: 0n,
  tickLowerId: -100,
  tickUpperId: 100,
  ...set,
});

const end = (
  tick: number,
  x: bigint,
  y: bigint,
  gross = 1n
): TickFeeGrowth => ({
  tick,
  liquidityGross: gross,
  feeGrowthOutsideX: x,
  feeGrowthOutsideY: y,
});

describe("positions as the SDK's client reads them", () => {
  test("the vectors hold positions of every kind", () => {
    const notes = VECTORS.positions.map((vector) => vector.note);
    for (const note of [
      "the price inside the range",
      "the price on the range's lower tick",
      "the price one tick below the range",
      "the price on the range's upper tick",
      "the lower tick holds nothing",
      "the upper tick holds nothing",
      "liquidity of all three kinds counts",
      "a slot that holds nothing keeps what is pending",
      "two ranges that both earn",
      "more earned than a u64 holds",
      "pending and earned together more than a u64 holds",
    ])
      expect(notes).toContain(note);
    expect(VECTORS.positions.length).toBeGreaterThan(20);
  });

  test("every slot of every position can claim what the SDK says, or nothing at all where it refuses", () => {
    let slots = 0;
    for (const vector of VECTORS.positions) {
      const position = decodeDlmmPositionArray(bytes(vector.position));
      const ticks = new Map(
        vector.tickArrays
          .flatMap((array) => decodeDlmmTickArray(bytes(array.data)).ticks)
          .map((tick) => [tick.tickId, tick])
      );
      const claim = () =>
        position.slots.map((slot) => {
          // A slot that holds nothing isn't counted again: what is pending
          // stays.
          if (slotLiquidity(slot) === 0n)
            return { tokens: slot.feePendingX, lamports: slot.feePendingY };
          return pendingFees(
            slot,
            feeGrowthInside({
              tickCurrent: vector.tickCurrentId,
              lower: growthOf(ticks.get(slot.tickLowerId)!),
              upper: growthOf(ticks.get(slot.tickUpperId)!),
              feeGrowthGlobalX: BigInt(vector.feeGrowthGlobalX),
              feeGrowthGlobalY: BigInt(vector.feeGrowthGlobalY),
            })
          );
        });
      if ("error" in vector.sdk) {
        expect(claim).toThrow(RangeError);
        continue;
      }
      const fees = claim();
      expect({
        note: vector.note,
        slots: fees.map((fee, index) => ({
          index,
          feeX: fee.tokens.toString(),
          feeY: fee.lamports.toString(),
        })),
      }).toEqual({ note: vector.note, slots: vector.sdk.slots });
      expect(fees.reduce((sum, fee) => sum + fee.lamports, 0n)).toBe(
        BigInt(vector.sdk.feeY)
      );
      expect(fees.reduce((sum, fee) => sum + fee.tokens, 0n)).toBe(
        BigInt(vector.sdk.feeX)
      );
      slots += fees.length;
    }
    expect(slots).toBeGreaterThan(20);
    // The SDK refused the two that are too large, and only those.
    expect(
      VECTORS.positions
        .filter((vector) => "error" in vector.sdk)
        .map((vector) => vector.note)
    ).toEqual([
      "more earned than a u64 holds",
      "pending and earned together more than a u64 holds",
    ]);
  });
});

describe("what the position of a Bench pool can claim", () => {
  test("every made-up Bench pool: what the SDK's client says of its accounts", () => {
    const where = { below: 0, inside: 0, above: 0 };
    for (const { state, pool } of BENCH_STATES) {
      const position = decodeDlmmPositionArray(bytes(state.position));
      const { claimable } = state.sdk;
      if ("error" in claimable) throw new Error(`${state.name}: no figure`);
      expect({ state: state.name, ...claimableFees(pool, position) }).toEqual({
        state: state.name,
        tokens: BigInt(claimable.feeX),
        lamports: BigInt(claimable.feeY),
      });
      // A Bench pool takes its fee in SOL only.
      expect(claimable.feeX).toBe("0");
      if (pool.tickCurrent < pool.floor.tick) where.below++;
      else if (pool.tickCurrent < pool.top.tick) where.inside++;
      else where.above++;
    }
    // With the price inside the range, below it and above it.
    expect(where.inside).toBeGreaterThan(25);
    expect(where.below).toBeGreaterThan(1);
    expect(where.above).toBeGreaterThan(0);
  });

  test("it is the same whether the pool was read with its position or without", () => {
    const state = stateNamed("after-1000-sol");
    const position = decodeDlmmPositionArray(bytes(state.position));
    expect(claimableFees(poolNamed("after-1000-sol"), position)).toEqual({
      tokens: 0n,
      lamports: BigInt(
        "feeY" in state.sdk.claimable ? state.sdk.claimable.feeY : "-1"
      ),
    });
  });

  test("another pool's position, or one with liquidity elsewhere, isn't the program's", () => {
    const pool = poolNamed("after-10-sol");
    const position = decodeDlmmPositionArray(
      inputOf(stateNamed("after-10-sol"), { position: true }).position!.data
    );
    expect(() => claimableFees(pool, { ...position, pool: pool.mint })).toThrow(
      "isn't this pool's"
    );
    expect(() =>
      claimableFees(pool, {
        ...position,
        slots: [{ ...position.slots[0], tickLowerId: pool.floor.tick - 32 }],
      })
    ).toThrow("outside the pool's range");
    // A slot that holds nothing adds what is pending in it.
    const [range] = position.slots;
    const more = claimableFees(pool, {
      ...position,
      slots: [range, slotWith({ feePendingX: 3n, feePendingY: 4n })],
    });
    const alone = claimableFees(pool, position);
    expect(more).toEqual({
      tokens: alone.tokens + 3n,
      lamports: alone.lamports + 4n,
    });
  });
});

describe("the growth inside a range, by hand", () => {
  // The pool's counters stand at 100 (tokens) and 1,000 (SOL), per unit of
  // liquidity.
  const global = { feeGrowthGlobalX: 100n * Q, feeGrowthGlobalY: 1_000n * Q };

  test("with the price inside: all but what the two ticks hold as earned outside", () => {
    // 10 and 100 were earned below the lower tick, 5 and 50 above the
    // upper one.
    expect(
      feeGrowthInside({
        tickCurrent: 0,
        lower: end(-100, 10n * Q, 100n * Q),
        upper: end(100, 5n * Q, 50n * Q),
        ...global,
      })
    ).toEqual({ x: 85n * Q, y: 850n * Q });
  });

  test("with the price below: the lower tick's figure is then what was earned above it", () => {
    // Above the lower tick 10 and 100 were earned, of which 5 and 50 above
    // the upper one too.
    expect(
      feeGrowthInside({
        tickCurrent: -101,
        lower: end(-100, 10n * Q, 100n * Q),
        upper: end(100, 5n * Q, 50n * Q),
        ...global,
      })
    ).toEqual({ x: 5n * Q, y: 50n * Q });
  });

  test("with the price on the upper tick or above: the upper tick's figure is what was earned below it", () => {
    // Below the upper tick 60 and 600 were earned, of which 10 and 100
    // below the lower one too.
    for (const tickCurrent of [100, 5_000])
      expect(
        feeGrowthInside({
          tickCurrent,
          lower: end(-100, 10n * Q, 100n * Q),
          upper: end(100, 60n * Q, 600n * Q),
          ...global,
        })
      ).toEqual({ x: 50n * Q, y: 500n * Q });
  });

  test("the price on the lower tick is inside the range, one below it isn't", () => {
    const of = (tickCurrent: number) =>
      feeGrowthInside({
        tickCurrent,
        lower: end(-100, 10n * Q, 100n * Q),
        upper: end(100, 5n * Q, 50n * Q),
        ...global,
      });
    expect(of(-100)).toEqual(of(0));
    expect(of(-101)).not.toEqual(of(0));
    expect(of(99)).toEqual(of(0));
    expect(of(100)).not.toEqual(of(0));
  });

  test("a tick that holds nothing counts as if everything had been earned below it", () => {
    // An empty lower tick: nothing inside.
    expect(
      feeGrowthInside({
        tickCurrent: 0,
        lower: end(-100, 10n * Q, 100n * Q, 0n),
        upper: end(100, 5n * Q, 50n * Q),
        ...global,
      })
    ).toEqual({ x: U128 - 5n * Q, y: U128 - 50n * Q });
    // An empty upper tick: nothing above it.
    expect(
      feeGrowthInside({
        tickCurrent: 0,
        lower: end(-100, 10n * Q, 100n * Q),
        upper: end(100, 5n * Q, 50n * Q, 0n),
        ...global,
      })
    ).toEqual({ x: 90n * Q, y: 900n * Q });
  });

  test("the counters wrap around at 2^128, and so does the difference", () => {
    // The pool's counter has wrapped since the lower tick's figure was
    // taken.
    expect(
      feeGrowthInside({
        tickCurrent: 0,
        lower: end(-100, U128 - 4n, U128 - 40n),
        upper: end(100, 0n, 0n),
        feeGrowthGlobalX: 6n,
        feeGrowthGlobalY: 60n,
      })
    ).toEqual({ x: 10n, y: 100n });
  });
});

describe("what a slot is owed, by hand", () => {
  test("its liquidity times the growth since its checkpoint, on top of what is pending", () => {
    // 1,000 units of liquidity; the range earned 3 lamports a unit since.
    const slot = slotWith({
      unlockedLiquidity: 1_000n,
      feeGrowthCheckpointY: 7n * Q,
      feePendingX: 5n,
      feePendingY: 11n,
    });
    expect(pendingFees(slot, { x: 0n, y: 10n * Q })).toEqual({
      tokens: 5n,
      lamports: 3_011n,
    });
    // The token's growth earns the same way: 2 base units a unit (0 to 2).
    expect(pendingFees(slot, { x: 2n * Q, y: 10n * Q })).toEqual({
      tokens: 2_005n,
      lamports: 3_011n,
    });
    // Without anything pending, only what the liquidity earned.
    expect(
      pendingFees(
        { ...slot, feePendingX: 0n, feePendingY: 0n },
        {
          x: 2n * Q,
          y: 10n * Q,
        }
      )
    ).toEqual({ tokens: 2_000n, lamports: 3_000n });
  });

  test("rounded down, per token", () => {
    const slot = slotWith({ unlockedLiquidity: 3n });
    // 3 units at half a lamport each: 1 lamport; at a third each: 0.
    expect(pendingFees(slot, { x: Q / 3n, y: Q / 2n })).toEqual({
      tokens: 0n,
      lamports: 1n,
    });
    // On 10 units, a hair under a lamport in all is nothing yet; a hair
    // over it is one.
    const ten = slotWith({ unlockedLiquidity: 10n });
    expect(pendingFees(ten, { x: 0n, y: Q / 10n - 1n }).lamports).toBe(0n);
    expect(pendingFees(ten, { x: 0n, y: Q / 10n + 1n }).lamports).toBe(1n);
    expect(pendingFees(ten, { x: Q / 10n + 1n, y: 0n }).tokens).toBe(1n);
  });

  test("without liquidity nothing is earned, only what is pending", () => {
    const inside = { x: 1_000n * Q, y: 1_000n * Q };
    expect(pendingFees(slotWith({}), inside)).toEqual({
      tokens: 0n,
      lamports: 0n,
    });
    expect(
      pendingFees(slotWith({ feePendingX: 5n, feePendingY: 11n }), inside)
    ).toEqual({ tokens: 5n, lamports: 11n });
  });

  test("liquidity locked for good and liquidity vesting earn like the rest; what vesting released isn't counted twice", () => {
    const slot = slotWith({
      unlockedLiquidity: 100n,
      permanentLockedLiquidity: 200n,
      vestingLiquidity: 300n,
      releasedVestingLiquidity: 999n,
    });
    expect(pendingFees(slot, { x: 0n, y: 2n * Q })).toEqual({
      tokens: 0n,
      lamports: 1_200n,
    });
  });

  test("a checkpoint above the growth is a counter that wrapped", () => {
    const slot = slotWith({
      unlockedLiquidity: 1n << 64n,
      feeGrowthCheckpointY: U128 - 5n,
    });
    expect(pendingFees(slot, { x: 0n, y: 7n })).toEqual({
      tokens: 0n,
      lamports: 12n,
    });
  });

  test("more than a u64 holds is refused, as the program refuses it", () => {
    const slot = slotWith({ unlockedLiquidity: 1n << 64n });
    expect(pendingFees(slot, { x: 0n, y: U64_MAX })).toEqual({
      tokens: 0n,
      lamports: U64_MAX,
    });
    expect(() => pendingFees(slot, { x: 0n, y: U64_MAX + 1n })).toThrow(
      RangeError
    );
    expect(() =>
      pendingFees({ ...slot, feePendingY: 1n }, { x: 0n, y: U64_MAX })
    ).toThrow(RangeError);
    expect(() => pendingFees(slot, { x: U64_MAX + 1n, y: 0n })).toThrow(
      RangeError
    );
  });

  test("nothing earned leaves what is pending, whatever the liquidity", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: (1n << 100n) - 1n }),
        fc.bigInt({ min: 0n, max: U128 - 1n }),
        fc.bigInt({ min: 0n, max: U64_MAX }),
        (liquidity, growth, pending) => {
          const slot = slotWith({
            unlockedLiquidity: liquidity,
            feeGrowthCheckpointX: growth,
            feeGrowthCheckpointY: growth,
            feePendingX: pending,
            feePendingY: pending,
          });
          expect(pendingFees(slot, { x: growth, y: growth })).toEqual({
            tokens: pending,
            lamports: pending,
          });
        }
      ),
      propertyOptions()
    );
  });

  test("a slot is owed no more than its liquidity's share of what was earned, and at most a lamport less", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 1n, max: (1n << 64n) - 1n }),
        fc.bigInt({ min: 0n, max: (1n << 60n) - 1n }),
        fc.bigInt({ min: 0n, max: U128 - 1n }),
        (liquidity, growth, checkpoint) => {
          const slot = slotWith({
            unlockedLiquidity: liquidity,
            feeGrowthCheckpointY: checkpoint,
          });
          const inside = { x: 0n, y: (checkpoint + growth) % U128 };
          const { lamports } = pendingFees(slot, inside);
          expect(lamports * Q <= liquidity * growth).toBe(true);
          expect((lamports + 1n) * Q > liquidity * growth).toBe(true);
        }
      ),
      propertyOptions()
    );
  });
});
