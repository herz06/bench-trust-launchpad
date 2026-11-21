/**
 * Which pools Bench quotes. Every made-up Bench pool of the vectors
 * (sdk-parity.vectors.json: the accounts as spike/scripts/22-dlmm-vectors.ts
 * wrote them and Meteora's SDK read them) must be read as one, with the
 * numbers the SDK read; and each of them with one thing changed that makes
 * it another kind of pool must be refused, for the right reason. No
 * network:
 *   bun test --conditions=react-server app/lib/dlmm
 */
import { describe, expect, test } from "bun:test";
import { address } from "@solana/kit";
import fc from "fast-check";
import { WSOL_MINT_ADDRESS } from "../launch-addresses";
import { propertyOptions } from "../property-testing";
import {
  DLMM_POOL_HEADER_SIZE,
  DLMM_POOL_REWARDS_SIZE,
  DLMM_POSITION_ARRAY_HEADER_SIZE,
  DLMM_POSITION_SLOT_SIZE,
  DLMM_TICK_ARRAY_HEADER_SIZE,
  DLMM_TICK_SIZE,
  decodeDlmmPool,
  decodeDlmmPositionArray,
} from "./accounts";
import {
  benchPoolOf,
  dlmmPoolOpened,
  dlmmPoolPaused,
  inspectBenchPool,
  slotLiquidity,
  swapTickArraysOf,
  type BenchPoolInput,
  type BenchPoolRefusal,
} from "./pool";
import { positionLamports } from "./numbers";
import { feeNumerator, maxSellTokens, quoteBuy, quoteSell } from "./quote";
import { sqrtPriceAtTick } from "./ticks";
import { accountLayout } from "./test-interface";
import {
  BENCH_STATES,
  STATES,
  VECTORS,
  inputOf,
  owned,
  stateNamed,
} from "./test-pools";

/** `value` as `size` little-endian bytes, two's complement if negative. */
function le(value: bigint | number, size: number): Uint8Array {
  let rest = BigInt.asUintN(size * 8, BigInt(value));
  const out = new Uint8Array(size);
  for (let i = 0; i < size; i++) {
    out[i] = Number(rest & 0xffn);
    rest >>= 8n;
  }
  return out;
}

const POOL_FIELDS = new Map(
  accountLayout("Pool").fields.map((leaf) => [leaf.path, leaf])
);

/** Writes a number into a field of a pool's header, found in the interface file. */
function setPool(data: Uint8Array, path: string, value: bigint | number): void {
  const leaf = POOL_FIELDS.get(path);
  if (!leaf) throw new Error(`a pool has no ${path}`);
  data.set(le(value, leaf.size), leaf.offset);
}

/** Where a tick's fields sit in its 160 bytes (the SDK's TICK_LAYOUT; accounts.test.ts). */
const TICK = {
  sqrtPrice: [0, 16],
  liquidityNet: [16, 16],
  liquidityGross: [32, 16],
  refCount: [80, 8],
  tickId: [88, 4],
  openOrderAmount: [96, 8],
  totalProcessingOrderAmount: [104, 8],
  processedOrderRemainingAmount: [112, 8],
  orderAge: [120, 8],
  fulfilledOrderAmountX: [128, 8],
  fulfilledOrderAmountY: [136, 8],
  limitOrderFeeAskSide: [144, 8],
  limitOrderFeeBidSide: [152, 8],
} as const;

/** Writes a number into a field of the `index`-th tick of a tick array. */
function setTick(
  data: Uint8Array,
  index: number,
  field: keyof typeof TICK,
  value: bigint | number
): void {
  const [offset, size] = TICK[field];
  data.set(
    le(value, size),
    DLMM_TICK_ARRAY_HEADER_SIZE + index * DLMM_TICK_SIZE + offset
  );
}

/** Where a slot's fields sit in its 128 bytes (the SDK's POSITION_LAYOUT). */
const SLOT = {
  unlockedLiquidity: [0, 16],
  permanentLockedLiquidity: [16, 16],
  vestingLiquidity: [32, 16],
  tickLowerId: [112, 4],
  tickUpperId: [116, 4],
} as const;

function setSlot(
  data: Uint8Array,
  index: number,
  field: keyof typeof SLOT,
  value: bigint | number
): void {
  const [offset, size] = SLOT[field];
  data.set(
    le(value, size),
    DLMM_POSITION_ARRAY_HEADER_SIZE + index * DLMM_POSITION_SLOT_SIZE + offset
  );
}

type Account = "pool" | "floorTickArray" | "topTickArray" | "position";

/** A pool in the middle of its range: 10 SOL bought, 100 SOL template, tick spacing 32. */
const STATE = stateNamed("after-10-sol");
const TEMPLATE = VECTORS.templates[0];
const LIQUIDITY = BigInt(STATE.sdk.positionLiquidity);

/** What is read of that pool, position included, each account a copy to change. */
function read(): BenchPoolInput & Record<Account, { data: Uint8Array }> {
  const input = inputOf(STATE, { position: true });
  const copy = (account: BenchPoolInput["pool"]) =>
    owned(account!.data.slice());
  return {
    ...input,
    pool: copy(input.pool),
    floorTickArray: copy(input.floorTickArray),
    topTickArray: copy(input.topTickArray),
    position: copy(input.position!),
  };
}

/** The pool with one account's bytes changed. */
function changed(
  account: Account,
  change: (data: Uint8Array) => void
): BenchPoolInput {
  const input = read();
  change(input[account].data);
  return input;
}

/** The reason a pool is refused for; "none" if it isn't. */
function refusalOf(input: BenchPoolInput): BenchPoolRefusal | "none" {
  const inspected = inspectBenchPool(input);
  // What benchPoolOf says is the same, without the reason.
  expect(benchPoolOf(input)).toEqual(inspected.pool);
  return inspected.pool === null ? inspected.refusal : "none";
}

describe("the made-up Bench pools", () => {
  test("every one is read as a Bench pool, but the one whose swaps are off", () => {
    expect(STATES.length).toBeGreaterThan(35);
    for (const { state, pool } of STATES) {
      const expected = state.name !== "swaps-switched-off";
      expect(`${state.name}/${state.tickSpacing}: ${pool !== null}`).toBe(
        `${state.name}/${state.tickSpacing}: ${expected}`
      );
    }
    expect(refusalOf(inputOf(stateNamed("swaps-switched-off")))).toBe(
      "swaps-off"
    );
  });

  test("with the numbers the SDK read from the same accounts", () => {
    for (const { state, pool } of BENCH_STATES) {
      const template = VECTORS.templates.find(
        (entry) =>
          entry.tickSpacing === state.tickSpacing &&
          entry.startingMarketCap === "100000000000"
      )!;
      expect(pool.amm).toBe("dlmm");
      expect(pool.address as string).toBe(state.address);
      expect(pool.mint as string).toBe(state.mint);
      expect(pool.sqrtPrice).toBe(BigInt(state.sdk.sqrtPrice));
      expect(pool.tickCurrent).toBe(state.sdk.tickCurrentId);
      expect(pool.activeLiquidity).toBe(BigInt(state.sdk.liquidity));
      expect(pool.liquidity).toBe(BigInt(state.sdk.positionLiquidity));
      expect(pool.tickSpacing).toBe(state.tickSpacing);
      // The range is the template's.
      expect(pool.floor.tick).toBe(template.floorTick);
      expect(pool.floor.sqrtPrice).toBe(BigInt(template.floorSqrtPrice));
      expect(pool.floor.tickArrayIndex).toBe(template.floorTickArrayIndex);
      expect(pool.top.tick).toBe(template.topTick);
      expect(pool.top.sqrtPrice).toBe(BigInt(template.topSqrtPrice));
      expect(pool.top.tickArrayIndex).toBe(template.topTickArrayIndex);
      // And the fee Bench's, with the template's step.
      expect(pool.fee).toEqual({
        cliffFeeNumerator: 15_000_000n,
        reductionFactor: 600_000n,
        sqrtPriceStepBps: template.feeSqrtPriceStepBps,
        schedulerExpirationDuration: 0xffff_ffff,
        numberOfPeriod: 19,
      });
      expect(pool.bitmapExtensionInitialized).toBe(
        state.sdk.bitmapExtensionNamed
      );
      expect(pool.partnerFeeBps).toBe(
        state.name === "with-a-partner-share" ? 2_000 : 0
      );
      expect(pool.hasPartner).toBe(true);
      expect(pool.launchPool).toBe(state.name === "as-a-launch-pool");
    }
  });

  test("the range's liquidity is the floor tick's, also where the pool has none active", () => {
    // After a sale that took everything down to the floor, and in a pool
    // bought empty.
    for (const name of ["crossed", "one-token-bought-empty"]) {
      const state = stateNamed(name);
      const pool = benchPoolOf(inputOf(state))!;
      expect(state.sdk.liquidity).toBe("0");
      expect(pool.activeLiquidity).toBe(0n);
      expect(pool.liquidity).toBe(BigInt(state.sdk.positionLiquidity));
      expect(pool.liquidity > 0n).toBe(true);
    }
    const crossed = benchPoolOf(inputOf(stateNamed("crossed")))!;
    expect(crossed.tickCurrent).toBe(crossed.floor.tick - 1);
    expect(crossed.sqrtPrice).toBe(crossed.floor.sqrtPrice);
    const emptied = benchPoolOf(inputOf(stateNamed("one-token-bought-empty")))!;
    expect(emptied.tickCurrent).toBe(emptied.top.tick);
    expect(emptied.sqrtPrice).toBe(emptied.top.sqrtPrice);
  });

  test("with the position read too, it is the same pool", () => {
    for (const { state, pool } of BENCH_STATES) {
      expect(benchPoolOf(inputOf(state, { position: true }))).toEqual(pool);
      const [slot] = decodeDlmmPositionArray(
        inputOf(state, { position: true }).position!.data
      ).slots;
      expect(slotLiquidity(slot)).toBe(pool.liquidity);
    }
  });

  test("a trade names the tick arrays the SDK names", () => {
    const list = (indexes: number[]) => indexes.join(" ");
    for (const { state, pool } of BENCH_STATES) {
      const at = `${state.name}/${state.tickSpacing}`;
      expect(`${at}: ${list(swapTickArraysOf(pool, "buy"))}`).toBe(
        `${at}: ${state.sdk.buyTickArrays}`
      );
      expect(`${at}: ${list(swapTickArraysOf(pool, "sell"))}`).toBe(
        `${at}: ${state.sdk.sellTickArrays}`
      );
    }
    // Both ways a buy names them are among the states, and a sale that
    // passes the top first.
    const buys = new Set(
      BENCH_STATES.map(({ state }) => state.sdk.buyTickArrays)
    );
    expect([...buys].sort()).toEqual(["-14 108", "-7 54", "108", "54"].sort());
    const sells = new Set(
      BENCH_STATES.map(({ state }) => state.sdk.sellTickArrays)
    );
    expect([...sells].sort()).toEqual(["-14", "-7", "108 -14"].sort());
  });

  test("ticks that exist and hold nothing are no hindrance", () => {
    const state = stateNamed("with-empty-ticks");
    const plain = benchPoolOf(inputOf(stateNamed("after-10-sol")))!;
    const pool = benchPoolOf(inputOf(state))!;
    // Three ticks in the floor's array, two in the top's.
    expect(inputOf(state).floorTickArray!.data).toHaveLength(64 + 3 * 160);
    expect(inputOf(state).topTickArray!.data).toHaveLength(64 + 2 * 160);
    expect(pool.liquidity).toBe(plain.liquidity);
    expect(pool.floor.tick).toBe(plain.floor.tick);
    expect(pool.top.tick).toBe(plain.top.tick);
  });

  test("adding switched off is still a pool to trade in", () => {
    expect(refusalOf(inputOf(stateNamed("adding-switched-off")))).toBe("none");
  });
});

describe("what isn't a Bench pool", () => {
  test("the pool as it is, is one", () => {
    expect(refusalOf(read())).toBe("none");
    expect(LIQUIDITY > 0n).toBe(true);
  });

  test("no account, another program's, or not a pool account", () => {
    expect(refusalOf({ ...read(), pool: null })).toBe("not-a-pool");
    expect(
      refusalOf({
        ...read(),
        pool: {
          owner: address("cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG"),
          data: read().pool.data,
        },
      })
    ).toBe("not-a-pool");
    expect(refusalOf(changed("pool", (data) => (data[0] ^= 1)))).toBe(
      "not-a-pool"
    );
    expect(
      refusalOf({ ...read(), pool: owned(read().pool.data.subarray(0, 700)) })
    ).toBe("not-a-pool");
    // A tick array where the pool should be.
    expect(refusalOf({ ...read(), pool: read().floorTickArray })).toBe(
      "not-a-pool"
    );
  });

  test("another token, another quote token, or Token-2022", () => {
    expect(refusalOf({ ...read(), mint: WSOL_MINT_ADDRESS })).toBe(
      "other-tokens"
    );
    // Token Y isn't wrapped SOL.
    expect(refusalOf(changed("pool", (data) => (data[40] ^= 1)))).toBe(
      "other-tokens"
    );
    expect(
      refusalOf(changed("pool", (data) => setPool(data, "tokenXFlag", 1)))
    ).toBe("other-tokens");
    expect(
      refusalOf(changed("pool", (data) => setPool(data, "tokenYFlag", 1)))
    ).toBe("other-tokens");
  });

  test("another access rule, or none, or rewards beside it", () => {
    // No extension: the header alone is then the whole pool.
    expect(
      refusalOf(changed("pool", (data) => setPool(data, "extensions", 0)))
    ).toBe("other-access");
    // Rewards and the access rule: the rewards come first.
    const withRewards = read();
    const { data } = withRewards.pool;
    const longer = new Uint8Array(data.length + DLMM_POOL_REWARDS_SIZE);
    longer.set(data.subarray(0, DLMM_POOL_HEADER_SIZE));
    longer.set(
      data.subarray(DLMM_POOL_HEADER_SIZE),
      DLMM_POOL_HEADER_SIZE + DLMM_POOL_REWARDS_SIZE
    );
    setPool(longer, "extensions", 3);
    expect(refusalOf({ ...withRewards, pool: owned(longer) })).toBe(
      "other-access"
    );
    // Swaps that open at a time, in either slot.
    const firstSlot = DLMM_POOL_HEADER_SIZE + 96;
    expect(refusalOf(changed("pool", (bytes) => (bytes[firstSlot] = 2)))).toBe(
      "other-access"
    );
    expect(
      refusalOf(changed("pool", (bytes) => (bytes[firstSlot + 16] = 2)))
    ).toBe("other-access");
    // Two open slots: nothing closes the pool to anyone.
    expect(
      refusalOf(changed("pool", (bytes) => (bytes[firstSlot + 16] = 0)))
    ).toBe("other-access");
  });

  test("who the rule lets in, and whether its target is reached, doesn't change what a trade fills for", () => {
    const firstSlot = DLMM_POOL_HEADER_SIZE + 96;
    // Another address let in, and the target reached.
    const input = changed("pool", (bytes) => {
      bytes[DLMM_POOL_HEADER_SIZE + 40] ^= 1;
      bytes[firstSlot + 17] = 1;
    });
    expect(refusalOf(input)).toBe("none");
  });

  test("a target reached is carried along as `opened`, read from the pool account alone", () => {
    const reachedAt = DLMM_POOL_HEADER_SIZE + 96 + 17;
    expect(benchPoolOf(read())?.opened).toBe(false);
    const opened = changed("pool", (bytes) => (bytes[reachedAt] = 1));
    expect(benchPoolOf(opened)?.opened).toBe(true);
    // Also once the pool no longer reads as Bench's: here its swaps are off.
    const offToo = changed("pool", (bytes) => (bytes[reachedAt] = 1));
    setPool(offToo.pool!.data, "poolStatus", 1);
    expect(benchPoolOf(offToo)).toBeNull();
    expect(dlmmPoolOpened(decodeDlmmPool(offToo.pool!.data))).toBe(true);
    expect(dlmmPoolOpened(decodeDlmmPool(read().pool!.data))).toBe(false);
    expect(dlmmPoolOpened({ activation: null })).toBe(false);
  });

  test("another fee", () => {
    const fee = (change: (data: Uint8Array) => void) =>
      refusalOf(changed("pool", change));
    const data = POOL_FIELDS.get("feeConfig.baseFee.data")!.offset;
    // A fixed fee, a time schedule, the exponential market-cap schedule.
    for (const mode of [0, 1, 2, 4])
      expect(
        fee((bytes) => setPool(bytes, "feeConfig.baseFee.baseFeeMode", mode))
      ).toBe("other-fee");
    // A fee for volatility on top.
    expect(
      fee((bytes) => setPool(bytes, "feeConfig.dynamicFee.initialized", 1))
    ).toBe("other-fee");
    // The fee in the token a trade pays out.
    expect(fee((bytes) => setPool(bytes, "collectFeeMode", 0))).toBe(
      "other-fee"
    );
    // A schedule counted in slots.
    expect(fee((bytes) => setPool(bytes, "activationType", 0))).toBe(
      "other-fee"
    );
    // Each of the schedule's own values: cliff, reduction, step, duration,
    // number of steps, and its padding.
    expect(fee((bytes) => bytes.set(le(15_000_001n, 8), data))).toBe(
      "other-fee"
    );
    expect(fee((bytes) => bytes.set(le(600_001n, 8), data + 8))).toBe(
      "other-fee"
    );
    for (const step of [
      TEMPLATE.feeSqrtPriceStepBps - 1,
      TEMPLATE.feeSqrtPriceStepBps + 1,
      // DAMM v2's step for the same 100 SOL, which starts 0.02% lower.
      15_970,
    ])
      expect(fee((bytes) => bytes.set(le(step, 4), data + 16))).toBe(
        "other-fee"
      );
    expect(fee((bytes) => bytes.set(le(0xffff_fffe, 4), data + 20))).toBe(
      "other-fee"
    );
    expect(fee((bytes) => bytes.set(le(18, 2), data + 24))).toBe("other-fee");
    expect(fee((bytes) => (bytes[data + 30] = 1))).toBe("other-fee");
  });

  test("swaps switched off", () => {
    for (const status of [1, 3])
      expect(
        refusalOf(
          changed("pool", (data) => setPool(data, "poolStatus", status))
        )
      ).toBe("swaps-off");
    expect(
      refusalOf(changed("pool", (data) => setPool(data, "poolStatus", 2)))
    ).toBe("none");
  });

  test("read whatever its status (`anyStatus`, for the fees): a paused pool is the same pool, and every other refusal stays", () => {
    const open = benchPoolOf(read());
    expect(open).not.toBeNull();
    for (const status of [1, 2, 3, 4, 0x8000, 0xffff]) {
      const paused = changed("pool", (data) =>
        setPool(data, "poolStatus", status)
      );
      expect(inspectBenchPool(paused, { anyStatus: true })).toEqual({
        pool: open!,
      });
      expect(benchPoolOf(paused, { anyStatus: true })).toEqual(open);
    }
    // Swaps off and Bench's fee changed: refused for the fee all the same.
    const both = changed("pool", (data) => {
      setPool(data, "poolStatus", 1);
      setPool(data, "collectFeeMode", 0);
    });
    expect(inspectBenchPool(both, { anyStatus: true })).toEqual({
      pool: null,
      refusal: "other-fee",
    });
    // Left out, or false: swaps off is refused as before.
    const swapsOff = changed("pool", (data) => setPool(data, "poolStatus", 1));
    expect(inspectBenchPool(swapsOff, {}).pool).toBeNull();
    expect(inspectBenchPool(swapsOff, { anyStatus: false }).pool).toBeNull();
  });

  test("dlmmPoolPaused: anything switched off, a bit this app doesn't know included", () => {
    expect(dlmmPoolPaused({ poolStatus: 0 })).toBe(false);
    for (const status of [1, 2, 3, 4, 0x8000, 0xffff])
      expect(dlmmPoolPaused({ poolStatus: status })).toBe(true);
    // Read from the pool account as decoded.
    const input = read();
    expect(dlmmPoolPaused(decodeDlmmPool(input.pool.data))).toBe(false);
    setPool(input.pool.data, "poolStatus", 2);
    expect(dlmmPoolPaused(decodeDlmmPool(input.pool.data))).toBe(true);
  });

  test("more or fewer tick arrays than the range's two", () => {
    const bitmap = POOL_FIELDS.get("tickArrayBitmap")!.offset;
    // A third array holds something, between the two (tick array 0 is bit
    // 512, the first of the ninth u64), above the top's (tick array 200,
    // bit 712) or below the floor's (tick array -100, bit 412).
    expect(refusalOf(changed("pool", (data) => (data[bitmap + 64] |= 1)))).toBe(
      "other-liquidity"
    );
    expect(refusalOf(changed("pool", (data) => (data[bitmap + 89] |= 1)))).toBe(
      "other-liquidity"
    );
    expect(
      refusalOf(changed("pool", (data) => (data[bitmap + 51] |= 16)))
    ).toBe("other-liquidity");
    // One array only, and none.
    expect(
      refusalOf(
        changed("pool", (data) => data.fill(0, bitmap + 64, bitmap + 128))
      )
    ).toBe("other-liquidity");
    expect(
      refusalOf(changed("pool", (data) => data.fill(0, bitmap, bitmap + 128)))
    ).toBe("other-liquidity");
  });

  test("tick arrays that aren't the pool's two", () => {
    const input = read();
    expect(refusalOf({ ...input, floorTickArray: null })).toBe(
      "other-liquidity"
    );
    expect(refusalOf({ ...input, topTickArray: null })).toBe("other-liquidity");
    // The two the wrong way round, and the same one twice.
    expect(
      refusalOf({
        ...input,
        floorTickArray: input.topTickArray,
        topTickArray: input.floorTickArray,
      })
    ).toBe("other-liquidity");
    expect(refusalOf({ ...input, topTickArray: input.floorTickArray })).toBe(
      "other-liquidity"
    );
    // Another program's account, another pool's tick array, another index.
    expect(
      refusalOf({
        ...input,
        floorTickArray: {
          owner: address("cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG"),
          data: input.floorTickArray.data,
        },
      })
    ).toBe("other-liquidity");
    expect(refusalOf(changed("floorTickArray", (data) => (data[8] ^= 1)))).toBe(
      "other-liquidity"
    );
    expect(refusalOf(changed("topTickArray", (data) => (data[40] ^= 1)))).toBe(
      "other-liquidity"
    );
    expect(refusalOf(changed("topTickArray", (data) => (data[0] ^= 1)))).toBe(
      "other-liquidity"
    );
    // Cut in the middle of a tick.
    expect(
      refusalOf({
        ...input,
        floorTickArray: owned(input.floorTickArray.data.subarray(0, 200)),
      })
    ).toBe("other-liquidity");
  });

  test("something else than one range in them", () => {
    const tick = (
      account: "floorTickArray" | "topTickArray",
      field: keyof typeof TICK,
      value: bigint
    ) => refusalOf(changed(account, (data) => setTick(data, 0, field, value)));
    // Liquidity that ends on the floor, or more beginning than there is.
    expect(tick("floorTickArray", "liquidityNet", LIQUIDITY - 1n)).toBe(
      "other-liquidity"
    );
    expect(tick("floorTickArray", "liquidityNet", -LIQUIDITY)).toBe(
      "other-liquidity"
    );
    expect(tick("floorTickArray", "liquidityGross", LIQUIDITY + 1n)).toBe(
      "other-liquidity"
    );
    // The top doesn't end what the floor begins.
    expect(tick("topTickArray", "liquidityNet", -LIQUIDITY + 1n)).toBe(
      "other-liquidity"
    );
    expect(tick("topTickArray", "liquidityNet", LIQUIDITY)).toBe(
      "other-liquidity"
    );
    expect(tick("topTickArray", "liquidityGross", LIQUIDITY - 1n)).toBe(
      "other-liquidity"
    );
    // An order waits at the floor or at the top, or is partly filled.
    for (const account of ["floorTickArray", "topTickArray"] as const)
      for (const field of [
        "openOrderAmount",
        "processedOrderRemainingAmount",
      ] as const)
        expect(tick(account, field, 1n)).toBe("other-liquidity");
    // Nothing at all in an array.
    expect(
      refusalOf(
        changed("floorTickArray", (data) => {
          setTick(data, 0, "liquidityNet", 0n);
          setTick(data, 0, "liquidityGross", 0n);
        })
      )
    ).toBe("other-liquidity");
  });

  test("a second tick in use in one of the arrays", () => {
    const state = stateNamed("with-empty-ticks");
    const withTicks = (
      account: "floorTickArray" | "topTickArray",
      change: (data: Uint8Array) => void
    ) => {
      const input = inputOf(state);
      const data = input[account]!.data.slice();
      change(data);
      return refusalOf({ ...input, [account]: owned(data) });
    };
    expect(refusalOf(inputOf(state))).toBe("none");
    // The floor's array holds the tick below the floor, the floor, the
    // tick above it; the top's the tick below the top and the top.
    for (const index of [0, 2]) {
      expect(
        withTicks("floorTickArray", (data) =>
          setTick(data, index, "liquidityGross", 1n)
        )
      ).toBe("other-liquidity");
      expect(
        withTicks("floorTickArray", (data) =>
          setTick(data, index, "liquidityNet", -1n)
        )
      ).toBe("other-liquidity");
      expect(
        withTicks("floorTickArray", (data) =>
          setTick(data, index, "openOrderAmount", 1n)
        )
      ).toBe("other-liquidity");
    }
    expect(
      withTicks("topTickArray", (data) =>
        setTick(data, 0, "processedOrderRemainingAmount", 1n)
      )
    ).toBe("other-liquidity");
  });

  test("what a past order leaves behind on a tick doesn't count", () => {
    // A pull places an order at the floor and takes it back: its
    // bookkeeping may stay, and nothing of it is on a swap's way.
    const input = changed("floorTickArray", (data) => {
      for (const field of [
        "refCount",
        "totalProcessingOrderAmount",
        "orderAge",
        "fulfilledOrderAmountX",
        "fulfilledOrderAmountY",
        "limitOrderFeeAskSide",
        "limitOrderFeeBidSide",
      ] as const)
        setTick(data, 0, field, 7n);
    });
    expect(refusalOf(input)).toBe("none");
  });

  test("another range than a usable floor up to the highest tick", () => {
    const spacing = TEMPLATE.tickSpacing;
    // The floor on a tick the pool can't use, with that tick's price.
    expect(
      refusalOf(
        changed("floorTickArray", (data) => {
          setTick(data, 0, "tickId", TEMPLATE.floorTick + 1);
          setTick(
            data,
            0,
            "sqrtPrice",
            sqrtPriceAtTick(TEMPLATE.floorTick + 1)
          );
        })
      )
    ).toBe("other-range");
    // A range that ends one usable tick short of the top.
    expect(
      refusalOf(
        changed("topTickArray", (data) => {
          setTick(data, 0, "tickId", TEMPLATE.topTick - spacing);
          setTick(
            data,
            0,
            "sqrtPrice",
            sqrtPriceAtTick(TEMPLATE.topTick - spacing)
          );
        })
      )
    ).toBe("other-range");
    // A tick whose price isn't the grid's.
    expect(
      refusalOf(
        changed("floorTickArray", (data) =>
          setTick(data, 0, "sqrtPrice", BigInt(TEMPLATE.floorSqrtPrice) + 1n)
        )
      )
    ).toBe("other-range");
    expect(
      refusalOf(
        changed("topTickArray", (data) =>
          setTick(data, 0, "sqrtPrice", BigInt(TEMPLATE.topSqrtPrice) - 1n)
        )
      )
    ).toBe("other-range");
    // A fee schedule that starts elsewhere than on the floor.
    expect(
      refusalOf(
        changed("pool", (data) =>
          setPool(data, "initSqrtPrice", BigInt(TEMPLATE.floorSqrtPrice) + 1n)
        )
      )
    ).toBe("other-range");
    // Another tick spacing than the range was made with.
    expect(
      refusalOf(changed("pool", (data) => setPool(data, "tickSpacing", 64)))
    ).toBe("other-range");
    expect(
      refusalOf(changed("pool", (data) => setPool(data, "tickSpacing", 0)))
    ).toBe("other-range");
    // A tick that sits in the wrong array.
    expect(
      refusalOf(
        changed("floorTickArray", (data) => {
          setTick(data, 0, "tickId", 0);
          setTick(data, 0, "sqrtPrice", sqrtPriceAtTick(0));
        })
      )
    ).toBe("other-range");
  });

  test("a price, a tick and an active liquidity that don't fit the range", () => {
    const pool = (change: (data: Uint8Array) => void) =>
      refusalOf(changed("pool", change));
    const floorPrice = BigInt(TEMPLATE.floorSqrtPrice);
    const topPrice = BigInt(TEMPLATE.topSqrtPrice);
    // Inside the range: all of the range's liquidity is active, and the
    // price is between the floor's and the top's.
    expect(pool((data) => setPool(data, "liquidity", LIQUIDITY - 1n))).toBe(
      "inconsistent"
    );
    expect(pool((data) => setPool(data, "liquidity", 0n))).toBe("inconsistent");
    expect(pool((data) => setPool(data, "sqrtPrice", floorPrice - 1n))).toBe(
      "inconsistent"
    );
    expect(pool((data) => setPool(data, "sqrtPrice", topPrice + 1n))).toBe(
      "inconsistent"
    );
    // Below it: nothing is active, and the price is no higher than the
    // floor's.
    expect(
      pool((data) => setPool(data, "tickCurrentId", TEMPLATE.floorTick - 1))
    ).toBe("inconsistent");
    expect(
      pool((data) => {
        setPool(data, "tickCurrentId", TEMPLATE.floorTick - 1);
        setPool(data, "liquidity", 0n);
      })
    ).toBe("inconsistent");
    expect(
      pool((data) => {
        setPool(data, "tickCurrentId", TEMPLATE.floorTick - 1);
        setPool(data, "liquidity", 0n);
        setPool(data, "sqrtPrice", floorPrice);
      })
    ).toBe("none");
    // Above it: nothing is active, and the price is no lower than the
    // top's.
    expect(
      pool((data) => setPool(data, "tickCurrentId", TEMPLATE.topTick))
    ).toBe("inconsistent");
    expect(
      pool((data) => {
        setPool(data, "tickCurrentId", TEMPLATE.topTick);
        setPool(data, "liquidity", 0n);
      })
    ).toBe("inconsistent");
    expect(
      pool((data) => {
        setPool(data, "tickCurrentId", TEMPLATE.topTick);
        setPool(data, "liquidity", 0n);
        setPool(data, "sqrtPrice", topPrice);
      })
    ).toBe("none");
  });

  test("a position that isn't the range's own", () => {
    const input = read();
    expect(refusalOf({ ...input, position: null })).toBe("other-position");
    expect(
      refusalOf({
        ...input,
        position: {
          owner: address("cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG"),
          data: input.position.data,
        },
      })
    ).toBe("other-position");
    // A tick array where the position should be, and another pool's
    // position.
    expect(refusalOf({ ...input, position: input.floorTickArray })).toBe(
      "other-position"
    );
    expect(refusalOf(changed("position", (data) => (data[8] ^= 1)))).toBe(
      "other-position"
    );
    // Less liquidity than the range has, more, or none.
    for (const liquidity of [LIQUIDITY - 1n, LIQUIDITY + 1n, 0n])
      expect(
        refusalOf(
          changed("position", (data) =>
            setSlot(data, 0, "unlockedLiquidity", liquidity)
          )
        )
      ).toBe("other-position");
    // Another range.
    expect(
      refusalOf(
        changed("position", (data) =>
          setSlot(data, 0, "tickLowerId", TEMPLATE.floorTick - 32)
        )
      )
    ).toBe("other-position");
    expect(
      refusalOf(
        changed("position", (data) =>
          setSlot(data, 0, "tickUpperId", TEMPLATE.topTick - 32)
        )
      )
    ).toBe("other-position");
  });

  test("the range's liquidity may be of any kind, and a second slot may be there empty", () => {
    // Locked for good and vesting count as the unlocked does.
    expect(
      refusalOf(
        changed("position", (data) => {
          setSlot(data, 0, "unlockedLiquidity", LIQUIDITY - 30n);
          setSlot(data, 0, "permanentLockedLiquidity", 10n);
          setSlot(data, 0, "vestingLiquidity", 20n);
        })
      )
    ).toBe("none");
    const input = read();
    const withSlot = (liquidity: bigint) => {
      const data = new Uint8Array(
        input.position.data.length + DLMM_POSITION_SLOT_SIZE
      );
      data.set(input.position.data);
      setSlot(data, 1, "unlockedLiquidity", liquidity);
      setSlot(data, 1, "tickLowerId", TEMPLATE.floorTick - 32);
      setSlot(data, 1, "tickUpperId", TEMPLATE.floorTick);
      return refusalOf({ ...input, position: owned(data) });
    };
    expect(withSlot(0n)).toBe("none");
    expect(withSlot(1n)).toBe("other-position");
  });

  test("the position is only asked about where it was read", () => {
    const { position, ...trade } = read();
    expect(position).toBeDefined();
    expect(refusalOf(trade)).toBe("none");
  });
});

describe("any accounts at all", () => {
  test("bytes that are no account of DLMM Pro's are no pool, and reading them doesn't throw", () => {
    const anyBytes = (most: number) =>
      fc.oneof(
        fc.uint8Array({ maxLength: most }),
        // With a pool's or a tick array's first bytes, to get past them.
        fc.uint8Array({ minLength: 8, maxLength: most }).map((data) => {
          data.set(read().pool.data.subarray(0, 8));
          return data;
        }),
        fc.uint8Array({ minLength: 8, maxLength: most }).map((data) => {
          data.set(read().floorTickArray.data.subarray(0, 8));
          return data;
        })
      );
    fc.assert(
      fc.property(
        anyBytes(1_200),
        anyBytes(600),
        anyBytes(600),
        anyBytes(600),
        (pool, floor, top, position) => {
          const input = read();
          expect(
            benchPoolOf({
              ...input,
              pool: owned(pool),
              floorTickArray: owned(floor),
              topTickArray: owned(top),
              position: owned(position),
            })
          ).toBeNull();
          // The real pool with any one of the others.
          expect(
            benchPoolOf({ ...input, floorTickArray: owned(floor) })
          ).toBeNull();
          expect(
            benchPoolOf({ ...input, topTickArray: owned(top) })
          ).toBeNull();
          expect(
            benchPoolOf({ ...input, position: owned(position) })
          ).toBeNull();
        }
      ),
      propertyOptions()
    );
  });

  test("a Bench pool with any byte of any account changed is refused or is still one that can be quoted", () => {
    let still = 0;
    fc.assert(
      fc.property(
        fc.constantFrom(...BENCH_STATES),
        fc.constantFrom(
          "pool" as const,
          "floorTickArray" as const,
          "topTickArray" as const,
          "position" as const
        ),
        fc.nat(),
        fc.integer({ min: 1, max: 255 }),
        fc.bigInt({ min: 1n, max: (1n << 64n) - 1n }),
        ({ state }, account, at, flip, amount) => {
          const input = inputOf(state, { position: true });
          const data = input[account]!.data.slice();
          data[at % data.length] ^= flip;
          const pool = benchPoolOf({ ...input, [account]: owned(data) });
          if (!pool) return;
          still++;
          // Whatever was changed, it wasn't what a quote stands on: none
          // of this throws, and the pool is one range with a price in it.
          expect(pool.liquidity > 0n).toBe(true);
          expect(pool.floor.sqrtPrice < pool.top.sqrtPrice).toBe(true);
          expect(feeNumerator(pool) > 0n).toBe(true);
          for (const quote of [quoteBuy(pool, amount), quoteSell(pool, amount)])
            if (quote) expect(quote.amountOut > 0n).toBe(true);
          expect(maxSellTokens(pool) >= 0n).toBe(true);
          expect(positionLamports(pool) >= 0n).toBe(true);
          expect(swapTickArraysOf(pool, "buy").length).toBeGreaterThan(0);
        }
      ),
      propertyOptions(2_000)
    );
    // Many bytes are no part of the shape: padding, counters, the price.
    expect(still).toBeGreaterThan(100);
  });
});
