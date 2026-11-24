/**
 * The account decoders against their two sources:
 * - DLMM Pro's interface file, for every header: the test works out where
 *   each field sits from the file alone and the decoder must read exactly
 *   that, for every field the file has;
 * - Meteora's SDK, for everything: accounts with something else in every
 *   field, and what the SDK's own decoders read from the same bytes
 *   (sdk-parity.vectors.json, written by spike/scripts/22-dlmm-vectors.ts).
 * No network:
 *   bun test --conditions=react-server app/lib/dlmm
 */
import { describe, expect, test } from "bun:test";
import { getAddressDecoder } from "@solana/kit";
import {
  DLMM_ACTIVATION_DATA_SIZE,
  DLMM_BASE_FEE_DATA_SIZE,
  DLMM_DYNAMIC_CONFIG_SIZE,
  DLMM_POOL_ACTIVATION_SIZE,
  DLMM_POOL_HEADER_SIZE,
  DLMM_POOL_REWARDS_SIZE,
  DLMM_POSITION_ARRAY_HEADER_SIZE,
  DLMM_POSITION_SLOT_SIZE,
  DLMM_SWAP_EVENT_SIZE,
  DLMM_TICK_ARRAY_HEADER_SIZE,
  DLMM_TICK_SIZE,
  decodeDlmmDynamicConfig,
  decodeDlmmPool,
  decodeDlmmPositionArray,
  decodeDlmmSwapEvent,
  decodeDlmmTickArray,
  isDlmmPartnerlessLaunchPool,
  type DlmmPool,
} from "./accounts";
import {
  EVENT_TAG,
  EVT_SWAP_DISCRIMINATOR,
  POOL_TYPE_DYNAMIC,
  POOL_TYPE_LAUNCH,
  POOL_TYPE_STATIC,
} from "./program";
import {
  accountLayout,
  discriminatorOf,
  readLeaf,
  structLayout,
  type Leaf,
} from "./test-interface";
import { VECTORS, bytes, fromHex, stateNamed, toHex } from "./test-pools";

/** An address of all zeroes: nobody. */
const NOBODY = "11111111111111111111111111111111";

/** Bytes that are the same on every run and different in every place. */
function noise(length: number, seed: number): Uint8Array {
  const out = new Uint8Array(length);
  let state = BigInt(seed) + 0x9e3779b97f4a7c15n;
  for (let i = 0; i < length; i++) {
    state = BigInt.asUintN(
      64,
      state * 6364136223846793005n + 1442695040888963407n
    );
    out[i] = Number(state >> 56n);
  }
  return out;
}

/** An account of `name` with noise in every byte after its discriminator. */
function noisy(name: string, length: number, seed: number): Uint8Array {
  const data = noise(length, seed);
  data.set(discriminatorOf("accounts", name));
  return data;
}

const isPadding = (path: string) => /(^|\.)padding\d*$/.test(path);
const at = (value: unknown, path: string): unknown =>
  path
    .split(".")
    .reduce(
      (inner, part) => (inner as Record<string, unknown> | undefined)?.[part],
      value
    );

/**
 * Every field the interface file gives the account, padding aside, is read
 * by the decoder from exactly the bytes the file puts it in.
 */
function expectFields(decoded: unknown, data: Uint8Array, fields: Leaf[]) {
  const read = fields.filter((leaf) => !isPadding(leaf.path));
  expect(read.length).toBeGreaterThan(0);
  for (const leaf of read) {
    const expected = readLeaf(data, leaf);
    const actual = at(decoded, leaf.path);
    if (leaf.kind === "pubkey")
      expect(`${leaf.path}: ${actual}`).toBe(
        `${leaf.path}: ${getAddressDecoder().decode(expected as Uint8Array)}`
      );
    else if (leaf.kind === "bytes")
      expect(`${leaf.path}: ${toHex(actual as Uint8Array)}`).toBe(
        `${leaf.path}: ${toHex(expected as Uint8Array)}`
      );
    else expect(`${leaf.path}: ${actual}`).toBe(`${leaf.path}: ${expected}`);
  }
}

/** A decoded account as the vectors write one: numbers as text, bytes as hex. */
function plain(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Uint8Array) return toHex(value);
  if (Array.isArray(value)) return value.map(plain);
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, inner]) => [key, plain(inner)])
    );
  return value;
}

/** What the SDK read, without the padding the app doesn't keep. */
function withoutPadding(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutPadding);
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !isPadding(key))
        .map(([key, inner]) => [key, withoutPadding(inner)])
    );
  return value;
}

describe("the sizes", () => {
  test("each header is as long as the interface file makes it", () => {
    expect(DLMM_POOL_HEADER_SIZE).toBe(accountLayout("Pool").size);
    expect(DLMM_POSITION_ARRAY_HEADER_SIZE).toBe(
      accountLayout("PositionArray").size
    );
    expect(DLMM_TICK_ARRAY_HEADER_SIZE).toBe(accountLayout("TickArray").size);
    expect(DLMM_DYNAMIC_CONFIG_SIZE).toBe(accountLayout("DynamicConfig").size);
    // Anchor's tag, the event's own, its fields.
    expect(DLMM_SWAP_EVENT_SIZE).toBe(8 + 8 + structLayout("EvtSwap").size);
    expect(DLMM_BASE_FEE_DATA_SIZE).toBe(
      accountLayout("Pool").fields.find(
        (leaf) => leaf.path === "feeConfig.baseFee.data"
      )!.size
    );
    expect(DLMM_ACTIVATION_DATA_SIZE).toBe(
      structLayout("PoolActivationInfoParameters").fields.find(
        (leaf) => leaf.path === "data"
      )!.size
    );
    // The access rule as the instruction that creates a pool carries it.
    expect(DLMM_POOL_ACTIVATION_SIZE).toBe(
      3 * 32 + 2 * structLayout("PoolActivationInfoParameters").size
    );
  });

  test("and as long as the SDK's own coder makes it", () => {
    const { constants } = VECTORS;
    expect(DLMM_POOL_HEADER_SIZE).toBe(constants.poolHeaderSize);
    expect(DLMM_POSITION_ARRAY_HEADER_SIZE).toBe(
      constants.positionArrayHeaderSize
    );
    expect(DLMM_TICK_ARRAY_HEADER_SIZE).toBe(constants.tickArrayHeaderSize);
    expect(DLMM_DYNAMIC_CONFIG_SIZE).toBe(constants.dynamicConfigSize);
  });

  test("what follows a header is as long as the SDK's decoders take it", () => {
    const { layouts } = VECTORS;
    // A pool with only the access rule; one with rewards before it.
    expect(bytes(layouts.pools[0].data)).toHaveLength(
      DLMM_POOL_HEADER_SIZE + DLMM_POOL_ACTIVATION_SIZE
    );
    expect(bytes(layouts.pools[3].data)).toHaveLength(
      DLMM_POOL_HEADER_SIZE + DLMM_POOL_REWARDS_SIZE + DLMM_POOL_ACTIVATION_SIZE
    );
    // An account without ticks, or without slots, is its header alone.
    for (const array of layouts.tickArrays)
      expect(bytes(array.data)).toHaveLength(
        DLMM_TICK_ARRAY_HEADER_SIZE +
          (array.ticks?.length ?? 0) * DLMM_TICK_SIZE
      );
    for (const position of layouts.positionArrays)
      expect(bytes(position.data)).toHaveLength(
        DLMM_POSITION_ARRAY_HEADER_SIZE +
          (position.slots?.length ?? 0) * DLMM_POSITION_SLOT_SIZE
      );
  });
});

describe("the headers, field by field from the interface file", () => {
  test("a pool", () => {
    const layout = accountLayout("Pool");
    for (const seed of [1, 2, 3]) {
      // Long enough for whichever extensions the noise says the pool has.
      const data = noisy(
        "Pool",
        layout.size + DLMM_POOL_REWARDS_SIZE + DLMM_POOL_ACTIVATION_SIZE,
        seed
      );
      expectFields(decodeDlmmPool(data), data, layout.fields);
    }
  });

  test("a position", () => {
    const layout = accountLayout("PositionArray");
    const data = noisy("PositionArray", layout.size, 4);
    expectFields(decodeDlmmPositionArray(data), data, layout.fields);
  });

  test("a tick array", () => {
    const layout = accountLayout("TickArray");
    const data = noisy("TickArray", layout.size, 5);
    expectFields(decodeDlmmTickArray(data), data, layout.fields);
  });

  test("a dynamic config", () => {
    const layout = accountLayout("DynamicConfig");
    const data = noisy("DynamicConfig", layout.size, 6);
    expectFields(decodeDlmmDynamicConfig(data), data, layout.fields);
  });

  test("a swap's event", () => {
    const layout = structLayout("EvtSwap");
    for (const seed of [7, 8]) {
      const fields = noise(layout.size, seed);
      // A bool is 0 or 1.
      for (const leaf of layout.fields)
        if (leaf.kind === "bool") fields[leaf.offset] &= 1;
      const data = new Uint8Array([
        ...EVENT_TAG,
        ...EVT_SWAP_DISCRIMINATOR,
        ...fields,
      ]);
      const event = decodeDlmmSwapEvent(data);
      expect(event).not.toBeNull();
      expectFields(event, fields, layout.fields);
    }
  });
});

/**
 * A pool account is decoded to what the SDK read from the same bytes: the
 * header as its coder has it and, where the pool has one, the access rule as
 * its decodePoolExtensionsFromData has it. Gives the decoded pool back.
 */
function expectPoolAsTheSdkReadsIt(
  data: Uint8Array,
  sdk: {
    header: unknown;
    activation?: { targetReached: boolean; targetIncreaseBps: string };
  }
): DlmmPool {
  const pool = decodeDlmmPool(data);
  const { activation, ...header } = pool;
  const expected = withoutPadding(sdk.header) as Record<string, unknown>;
  // The SDK has the bitmap as its 16 numbers, the lowest first.
  expected.tickArrayBitmap = (expected.tickArrayBitmap as string)
    .split(" ")
    .reduceRight((value, limb) => (value << 64n) | BigInt(limb), 0n)
    .toString();
  expect(plain(header)).toEqual(expected);

  if (!sdk.activation) {
    expect(activation).toBeNull();
    return pool;
  }
  expect(activation).not.toBeNull();
  const { target, ...rule } = activation!;
  const { targetReached, targetIncreaseBps, ...expectedRule } = sdk.activation;
  expect(plain(rule)).toEqual(expectedRule);
  expect(target).toEqual({
    increaseBps: BigInt(targetIncreaseBps),
    reached: targetReached,
  });
  return pool;
}

describe("accounts as the SDK reads them", () => {
  test("pools: the header, and the access rule wherever it sits", () => {
    for (const vector of VECTORS.layouts.pools)
      expectPoolAsTheSdkReadsIt(bytes(vector.data), vector);
    // Every kind of pool is among them.
    expect(
      VECTORS.layouts.pools.map((vector) => vector.header.extensions)
    ).toEqual([2, 2, 0, 3, 1]);
    expect(
      VECTORS.layouts.pools.map((vector) =>
        "activation" in vector ? vector.activation!.targetReached : null
      )
    ).toEqual([false, true, null, false, null]);
  });

  test("a launch pool, as Bench's program creates each token's: its kind, and no partner", () => {
    for (const vector of VECTORS.launchPools) {
      const data = bytes(vector.pool);
      expect(data).toHaveLength(
        DLMM_POOL_HEADER_SIZE + DLMM_POOL_ACTIVATION_SIZE
      );
      const pool = expectPoolAsTheSdkReadsIt(data, vector);
      // What the SDK read: its own number for a launch pool, and the
      // address of all zeroes, which is how its quote knows that a pool has
      // no partner.
      expect(vector.header.poolType).toBe(VECTORS.constants.poolTypeLaunchPool);
      expect(vector.header.poolPartner.partner).toBe(NOBODY);
      // And the decoder reads the same.
      expect(pool.poolType).toBe(POOL_TYPE_LAUNCH);
      expect(pool.poolPartner.partner as string).toBe(NOBODY);
      expect(pool.partnerFeeBps).toBe(0);
      expect(isDlmmPartnerlessLaunchPool(pool)).toBe(true);
      // It is the pool the SDK's own call creates (pool.initializeLaunchPool):
      // at that address, of those mints, with those reserves, created by
      // the token's state, which is the one address let in.
      const named = (name: string) =>
        vector.instructionAccounts.find((account) => account.name === name)!
          .address;
      expect(named("pool")).toBe(vector.address);
      expect(pool.tokenXMint as string).toBe(named("token_x_mint"));
      expect(pool.tokenYMint as string).toBe(named("token_y_mint"));
      expect(pool.reserveX as string).toBe(named("reserve_x"));
      expect(pool.reserveY as string).toBe(named("reserve_y"));
      expect(pool.creator as string).toBe(named("creator"));
      expect(pool.creator as string).toBe(vector.tokenState);
      expect(pool.activation!.whitelistedAddLiquidity as string).toBe(
        vector.tokenState
      );
      expect(pool.activation!.whitelistedRemoveLiquidity as string).toBe(
        vector.tokenState
      );
      expect(pool.activation!.whitelistedSwap as string).toBe(NOBODY);
      expect(pool.tickSpacing).toBe(vector.tickSpacing);
    }
    expect(VECTORS.launchPools.map((vector) => vector.tickSpacing)).toEqual([
      32, 64,
    ]);

    // The made-up pools of the states are of another kind, a dynamic
    // config's, with the config's pool creator as partner: the decoder
    // tells them apart. One of them was given a launch pool's type and
    // keeps that partner, so the two readings don't follow from each other.
    const viaConfig = decodeDlmmPool(bytes(stateNamed("fresh").pool));
    expect(viaConfig.poolType).toBe(POOL_TYPE_DYNAMIC);
    expect(viaConfig.poolPartner.partner as string).not.toBe(NOBODY);
    const typedOnly = decodeDlmmPool(
      bytes(stateNamed("as-a-launch-pool").pool)
    );
    expect(typedOnly.poolType).toBe(POOL_TYPE_LAUNCH);
    expect(typedOnly.poolPartner.partner as string).not.toBe(NOBODY);
  });

  test("only a launch pool with no partner and no partner's share is the kind Bench creates", () => {
    const data = bytes(VECTORS.launchPools[0].pool);
    expect(isDlmmPartnerlessLaunchPool(decodeDlmmPool(data))).toBe(true);
    // Each of the three readings alone makes it another kind: a byte
    // changed where the interface file puts the field.
    const { fields } = accountLayout("Pool");
    const changed = (path: string, byte: number, value: number) => {
      const leaf = fields.find((entry) => entry.path === path)!;
      expect(byte).toBeLessThan(leaf.size);
      const copy = data.slice();
      copy[leaf.offset + byte] = value;
      return decodeDlmmPool(copy);
    };
    for (const pool of [
      changed("poolType", 0, POOL_TYPE_DYNAMIC),
      changed("poolType", 0, POOL_TYPE_STATIC),
      changed("poolType", 0, 3),
      // The partner's first byte and its last.
      changed("poolPartner.partner", 0, 1),
      changed("poolPartner.partner", 31, 1),
      // A partner's share of one basis point, and of 256.
      changed("partnerFeeBps", 0, 1),
      changed("partnerFeeBps", 1, 1),
    ])
      expect(isDlmmPartnerlessLaunchPool(pool)).toBe(false);
    // A byte of another field changes nothing.
    expect(isDlmmPartnerlessLaunchPool(changed("poolStatus", 0, 2))).toBe(true);

    // And none of the states' pools is one: made up through a dynamic
    // config with a partner, one of them with a share for it, one with a
    // launch pool's type.
    for (const state of VECTORS.states)
      expect(
        `${state.name}: ${isDlmmPartnerlessLaunchPool(decodeDlmmPool(bytes(state.pool)))}`
      ).toBe(`${state.name}: false`);
    expect(
      decodeDlmmPool(bytes(stateNamed("with-a-partner-share").pool))
        .partnerFeeBps
    ).toBe(2_000);
  });

  test("an access rule without a slot that waits for a price has no target", () => {
    const data = bytes(VECTORS.layouts.pools[0].data).slice();
    // The second slot's mode: open instead.
    data[DLMM_POOL_HEADER_SIZE + 96 + 16] = 0;
    expect(decodeDlmmPool(data).activation!.target).toBeNull();
    // A slot that waits for a time isn't one either.
    data[DLMM_POOL_HEADER_SIZE + 96 + 16] = 2;
    expect(decodeDlmmPool(data).activation!.target).toBeNull();
    // The first slot can be the one.
    data[DLMM_POOL_HEADER_SIZE + 96] = 1;
    data.set(
      fromHex("01000000000000d204000000000000"),
      DLMM_POOL_HEADER_SIZE + 97
    );
    expect(decodeDlmmPool(data).activation!.target).toEqual({
      increaseBps: 1234n,
      reached: true,
    });
  });

  test("tick arrays: the header and every tick", () => {
    for (const vector of VECTORS.layouts.tickArrays) {
      const { ticks, ...header } = decodeDlmmTickArray(bytes(vector.data));
      expect(plain(header)).toEqual(withoutPadding(vector.header));
      expect(plain(ticks)).toEqual(vector.ticks ?? []);
    }
    expect(
      VECTORS.layouts.tickArrays.map((vector) => vector.ticks?.length ?? 0)
    ).toEqual([0, 1, 3]);
  });

  test("positions: the header and every slot", () => {
    for (const vector of VECTORS.layouts.positionArrays) {
      const { slots, ...header } = decodeDlmmPositionArray(bytes(vector.data));
      expect(plain(header)).toEqual(withoutPadding(vector.header));
      expect(plain(slots)).toEqual(vector.slots ?? []);
    }
    expect(
      VECTORS.layouts.positionArrays.map((vector) => vector.slots?.length ?? 0)
    ).toEqual([0, 1, 3]);
  });

  test("dynamic configs", () => {
    for (const vector of VECTORS.layouts.dynamicConfigs)
      expect(plain(decodeDlmmDynamicConfig(bytes(vector.data)))).toEqual(
        withoutPadding(vector.decoded)
      );
    expect(VECTORS.layouts.dynamicConfigs).toHaveLength(3);
  });

  test("swap events", () => {
    for (const vector of VECTORS.layouts.swapEvents) {
      const data = fromHex(vector.data);
      expect(data).toHaveLength(DLMM_SWAP_EVENT_SIZE);
      expect(plain(decodeDlmmSwapEvent(data))).toEqual(vector.decoded);
    }
    expect(VECTORS.layouts.swapEvents).toHaveLength(4);
  });

  test("the pools, tick arrays and positions of every made-up Bench pool", () => {
    for (const state of VECTORS.states) {
      const pool = decodeDlmmPool(bytes(state.pool));
      expect(pool.sqrtPrice).toBe(BigInt(state.sdk.sqrtPrice));
      expect(pool.tickCurrentId).toBe(state.sdk.tickCurrentId);
      expect(pool.liquidity).toBe(BigInt(state.sdk.liquidity));
      expect(pool.tickSpacing).toBe(state.tickSpacing);
      expect(pool.tokenXMint as string).toBe(state.mint);
      // Bench's rule: only the program's address for the token is let in.
      expect(pool.activation!.whitelistedAddLiquidity as string).toBe(
        state.tokenState
      );
      expect(pool.activation!.whitelistedRemoveLiquidity as string).toBe(
        state.tokenState
      );
      expect(pool.activation!.whitelistedSwap as string).toBe(
        "11111111111111111111111111111111"
      );
      expect(pool.activation!.target!.reached).toBe(false);
      const position = decodeDlmmPositionArray(bytes(state.position));
      expect(position.pool as string).toBe(state.address);
      expect(position.slots).toHaveLength(1);
      expect(position.slots[0].unlockedLiquidity).toBe(
        BigInt(state.sdk.positionLiquidity)
      );
      for (const array of [state.floorTickArray, state.topTickArray])
        expect(decodeDlmmTickArray(bytes(array)).pool as string).toBe(
          state.address
        );
    }
  });
});

describe("what isn't the account", () => {
  const pool = bytes(VECTORS.layouts.pools[0].data);
  const tickArray = bytes(VECTORS.layouts.tickArrays[1].data);
  const position = bytes(VECTORS.layouts.positionArrays[1].data);
  const config = bytes(VECTORS.layouts.dynamicConfigs[0].data);
  const event = fromHex(VECTORS.layouts.swapEvents[0].data);

  test("another account's data is refused by each decoder", () => {
    expect(() => decodeDlmmPool(tickArray)).toThrow("Not a DLMM Pro pool");
    expect(() => decodeDlmmPool(position)).toThrow("Not a DLMM Pro pool");
    expect(() => decodeDlmmTickArray(pool)).toThrow(
      "Not a DLMM Pro tick array"
    );
    expect(() => decodeDlmmPositionArray(pool)).toThrow(
      "Not a DLMM Pro position"
    );
    expect(() => decodeDlmmDynamicConfig(pool)).toThrow(
      "Not a DLMM Pro dynamic config"
    );
    expect(() => decodeDlmmPool(new Uint8Array(0))).toThrow();
    expect(() => decodeDlmmPool(new Uint8Array(2000))).toThrow();
  });

  test("an account cut short is refused", () => {
    expect(() => decodeDlmmPool(pool.subarray(0, 647))).toThrow(
      "Not a DLMM Pro pool"
    );
    // The header alone, of a pool that says it has an access rule.
    expect(() => decodeDlmmPool(pool.subarray(0, 648))).toThrow(
      "without its extensions"
    );
    expect(() => decodeDlmmPool(pool.subarray(0, 775))).toThrow(
      "without its extensions"
    );
    // A pool that says it has rewards and holds none.
    const rewards = bytes(VECTORS.layouts.pools[4].data);
    expect(() => decodeDlmmPool(rewards.subarray(0, 999))).toThrow(
      "without its extensions"
    );
    expect(decodeDlmmPool(rewards).activation).toBeNull();
    expect(() => decodeDlmmTickArray(tickArray.subarray(0, 63))).toThrow();
    expect(() => decodeDlmmPositionArray(position.subarray(0, 143))).toThrow();
    expect(() => decodeDlmmDynamicConfig(config.subarray(0, 87))).toThrow();
  });

  test("part of a tick or of a slot is refused, as the SDK refuses it", () => {
    expect(() =>
      decodeDlmmTickArray(tickArray.subarray(0, tickArray.length - 1))
    ).toThrow("part of a tick");
    expect(() =>
      decodeDlmmPositionArray(position.subarray(0, position.length - 1))
    ).toThrow("part of a slot");
    // The header alone holds no tick and no slot.
    expect(decodeDlmmTickArray(tickArray.subarray(0, 64)).ticks).toEqual([]);
    expect(decodeDlmmPositionArray(position.subarray(0, 144)).slots).toEqual(
      []
    );
  });

  test("only a swap's event is one", () => {
    expect(decodeDlmmSwapEvent(event)).not.toBeNull();
    expect(decodeDlmmSwapEvent(event.subarray(0, 170))).toBeNull();
    expect(decodeDlmmSwapEvent(new Uint8Array([...event, 0]))).toBeNull();
    // Without Anchor's tag (as a program log would carry it), or with
    // another event's.
    expect(decodeDlmmSwapEvent(event.subarray(8))).toBeNull();
    const other = event.slice();
    other[8] ^= 1;
    expect(decodeDlmmSwapEvent(other)).toBeNull();
    const untagged = event.slice();
    untagged[0] ^= 1;
    expect(decodeDlmmSwapEvent(untagged)).toBeNull();
    // A flag that is neither 0 nor 1.
    const flag = event.slice();
    flag[16 + 72] = 2;
    expect(decodeDlmmSwapEvent(flag)).toBeNull();
    expect(decodeDlmmSwapEvent(pool)).toBeNull();
  });
});
