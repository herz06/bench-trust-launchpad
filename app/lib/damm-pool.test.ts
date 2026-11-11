import { describe, expect, test } from "bun:test";
import { getAddressDecoder } from "@solana/kit";
import idl from "../../anchor/idls/cp_amm.json";
import {
  DAMM_POOL_SIZE,
  DAMM_POSITION_SIZE,
  decodeDammPool,
  decodeDammPosition,
  marketCapLamports,
} from "./damm-pool";
import {
  DAMM_MAX_SQRT_PRICE,
  launchTemplate,
  TOTAL_SUPPLY,
} from "./launch-template";

/**
 * The decoders read fixed offsets. These tests compute the same offsets from
 * DAMM v2's IDL (anchor/idls/cp_amm.json, which the program's CPI types are
 * generated from), so a mistake here or a layout change in a newer IDL fails.
 */

type IdlType =
  string | { array: [IdlType, number] } | { defined: { name: string } };
type IdlField = { name: string; type: IdlType };
type IdlStruct = { name: string; type: { fields?: IdlField[] } };

const structs = new Map(
  (idl.types as unknown as IdlStruct[]).map((struct) => [struct.name, struct])
);
const SIZES: Record<string, number> = {
  u8: 1,
  u16: 2,
  u32: 4,
  u64: 8,
  u128: 16,
  pubkey: 32,
};

function fieldsOf(struct: string): IdlField[] {
  const fields = structs.get(struct)?.type.fields;
  if (!fields) throw new Error(`the IDL has no struct ${struct}`);
  return fields;
}

function sizeOf(type: IdlType): number {
  if (typeof type === "string") {
    const size = SIZES[type];
    if (!size) throw new Error(`unexpected IDL type ${type}`);
    return size;
  }
  if ("array" in type) return sizeOf(type.array[0]) * type.array[1];
  return fieldsOf(type.defined.name).reduce(
    (sum, field) => sum + sizeOf(field.type),
    0
  );
}

/**
 * Where a field (a dotted path) starts in a zero-copy account's data, after
 * the 8-byte discriminator. DAMM v2's zero-copy structs are `bytemuck::Pod`,
 * which allows no padding a struct doesn't spell out as a field, so an offset
 * is the sum of the sizes before it.
 */
function offsetOf(account: string, path: string): number {
  let offset = 8;
  let struct = account;
  for (const name of path.split(".")) {
    const fields = fieldsOf(struct);
    const index = fields.findIndex((field) => field.name === name);
    if (index < 0) throw new Error(`${struct} has no field ${name}`);
    for (const field of fields.slice(0, index)) offset += sizeOf(field.type);
    const type = fields[index].type;
    struct =
      typeof type === "object" && "defined" in type ? type.defined.name : "";
  }
  return offset;
}

function discriminatorOf(account: string): number[] {
  const found = idl.accounts.find((entry) => entry.name === account);
  if (!found) throw new Error(`the IDL has no account ${account}`);
  return found.discriminator;
}

/** An account of `size` bytes with `account`'s discriminator and nothing else. */
function blank(account: string, size: number): Uint8Array {
  const data = new Uint8Array(size);
  data.set(discriminatorOf(account));
  return data;
}

/** Writes `value` little-endian into `size` bytes at `at`. */
function put(data: Uint8Array, at: number, size: number, value: bigint) {
  for (let i = 0; i < size; i++)
    data[at + i] = Number((value >> BigInt(8 * i)) & 0xffn);
}

/** 32 distinct bytes, and the address they are. */
function key(seed: number) {
  const bytes = Uint8Array.from({ length: 32 }, (_, i) => (seed + i) & 0xff);
  return { bytes, address: getAddressDecoder().decode(bytes) };
}

/** A 256-bit number whose 32 bytes are distinct, the lowest being `seed`. */
function wide(seed: number): bigint {
  let value = 0n;
  for (let i = 0; i < 32; i++)
    value |= BigInt((seed + i) & 0xff) << BigInt(8 * i);
  return value;
}

const template = launchTemplate(50_000_000_000n);

describe("decodeDammPool", () => {
  test("the account is as large as the IDL's Pool", () => {
    expect(8 + sizeOf({ defined: { name: "Pool" } })).toBe(DAMM_POOL_SIZE);
  });

  test("every field is read where the IDL puts it", () => {
    const data = blank("Pool", DAMM_POOL_SIZE);
    const at = (path: string) => offsetOf("Pool", path);
    // The market-cap scheduler lies in the base fee's 32 bytes.
    const scheduler = (field: string) =>
      at("pool_fees.base_fee.base_fee_info.data") +
      offsetOf("PodAlignedFeeMarketCapScheduler", field) -
      8;
    const [tokenA, tokenB, vaultA, vaultB, creator] = [1, 2, 3, 4, 5].map((n) =>
      key(40 * n)
    );

    put(data, scheduler("cliff_fee_numerator"), 8, 15_000_000n);
    put(data, scheduler("base_fee_mode"), 1, 3n);
    put(data, scheduler("number_of_period"), 2, 19n);
    put(data, scheduler("sqrt_price_step_bps"), 4, 22_803n);
    put(data, scheduler("scheduler_expiration_duration"), 4, 0xffff_ffffn);
    put(data, scheduler("reduction_factor"), 8, 600_000n);
    put(data, at("pool_fees.protocol_fee_percent"), 1, 20n);
    put(data, at("pool_fees.referral_fee_percent"), 1, 21n);
    put(data, at("pool_fees.dynamic_fee.initialized"), 1, 1n);
    put(data, at("pool_fees.init_sqrt_price"), 16, template.sqrtMinPrice);
    data.set(tokenA.bytes, at("token_a_mint"));
    data.set(tokenB.bytes, at("token_b_mint"));
    data.set(vaultA.bytes, at("token_a_vault"));
    data.set(vaultB.bytes, at("token_b_vault"));
    put(data, at("liquidity"), 16, template.launchLiquidity);
    put(data, at("sqrt_min_price"), 16, template.sqrtMinPrice + 1n);
    put(data, at("sqrt_max_price"), 16, DAMM_MAX_SQRT_PRICE);
    put(data, at("sqrt_price"), 16, 3n * template.sqrtMinPrice);
    put(data, at("activation_point"), 8, 1_800_000_000n);
    put(data, at("activation_type"), 1, 11n);
    put(data, at("pool_status"), 1, 12n);
    put(data, at("collect_fee_mode"), 1, 13n);
    put(data, at("fee_a_per_liquidity"), 32, wide(14));
    put(data, at("fee_b_per_liquidity"), 32, wide(77));
    put(data, at("permanent_lock_liquidity"), 16, template.anchorLiquidity);
    data.set(creator.bytes, at("creator"));

    expect(decodeDammPool(data)).toEqual({
      fee: {
        cliffFeeNumerator: 15_000_000n,
        baseFeeMode: 3,
        numberOfPeriod: 19,
        sqrtPriceStepBps: 22_803,
        schedulerExpirationDuration: 0xffff_ffff,
        reductionFactor: 600_000n,
      },
      protocolFeePercent: 20,
      referralFeePercent: 21,
      dynamicFee: true,
      initSqrtPrice: template.sqrtMinPrice,
      tokenAMint: tokenA.address,
      tokenBMint: tokenB.address,
      tokenAVault: vaultA.address,
      tokenBVault: vaultB.address,
      liquidity: template.launchLiquidity,
      sqrtMinPrice: template.sqrtMinPrice + 1n,
      sqrtMaxPrice: DAMM_MAX_SQRT_PRICE,
      sqrtPrice: 3n * template.sqrtMinPrice,
      activationPoint: 1_800_000_000n,
      activationType: 11,
      poolStatus: 12,
      collectFeeMode: 13,
      feeAPerLiquidity: wide(14),
      feeBPerLiquidity: wide(77),
      permanentLockLiquidity: template.anchorLiquidity,
      creator: creator.address,
    });
  });

  test("the fee counters are 256-bit numbers, lowest byte first", () => {
    const data = blank("Pool", DAMM_POOL_SIZE);
    const a = offsetOf("Pool", "fee_a_per_liquidity");
    const b = offsetOf("Pool", "fee_b_per_liquidity");
    // The first byte is worth 1, the last byte's top bit 2^255.
    data[a] = 1;
    data[b + 31] = 0x80;
    const { feeAPerLiquidity, feeBPerLiquidity } = decodeDammPool(data);
    expect(feeAPerLiquidity).toBe(1n);
    expect(feeBPerLiquidity).toBe(1n << 255n);
    // Each counter's 32 bytes, and no byte of its neighbors.
    data.fill(0xff, a, a + 32);
    data.fill(0, b, b + 32);
    expect(decodeDammPool(data).feeAPerLiquidity).toBe((1n << 256n) - 1n);
    expect(decodeDammPool(data).feeBPerLiquidity).toBe(0n);
  });

  test("anything but a pool account is refused", () => {
    const pool = blank("Pool", DAMM_POOL_SIZE);
    expect(() => decodeDammPool(pool)).not.toThrow();
    expect(() => decodeDammPool(pool.subarray(0, DAMM_POOL_SIZE - 1))).toThrow(
      "Not a DAMM v2 pool account"
    );
    expect(() => decodeDammPool(blank("Position", DAMM_POOL_SIZE))).toThrow(
      "Not a DAMM v2 pool account"
    );
    expect(() => decodeDammPool(new Uint8Array(DAMM_POOL_SIZE))).toThrow(
      "Not a DAMM v2 pool account"
    );
  });
});

describe("decodeDammPosition", () => {
  test("the account is as large as the IDL's Position", () => {
    expect(8 + sizeOf({ defined: { name: "Position" } })).toBe(
      DAMM_POSITION_SIZE
    );
  });

  test("every field is read where the IDL puts it", () => {
    const data = blank("Position", DAMM_POSITION_SIZE);
    const at = (path: string) => offsetOf("Position", path);
    const [pool, nftMint] = [6, 7].map((n) => key(30 * n));
    const unlocked = template.launchLiquidity - template.anchorLiquidity;

    data.set(pool.bytes, at("pool"));
    data.set(nftMint.bytes, at("nft_mint"));
    put(data, at("fee_a_per_token_checkpoint"), 32, wide(99));
    put(data, at("fee_b_per_token_checkpoint"), 32, wide(133));
    put(data, at("fee_a_pending"), 8, 111n);
    put(data, at("fee_b_pending"), 8, 222n);
    put(data, at("unlocked_liquidity"), 16, unlocked);
    put(data, at("vested_liquidity"), 16, 333n);
    put(data, at("permanent_locked_liquidity"), 16, template.anchorLiquidity);

    expect(decodeDammPosition(data)).toEqual({
      pool: pool.address,
      nftMint: nftMint.address,
      feeAPerTokenCheckpoint: wide(99),
      feeBPerTokenCheckpoint: wide(133),
      feeAPending: 111n,
      feeBPending: 222n,
      unlockedLiquidity: unlocked,
      vestedLiquidity: 333n,
      permanentLockedLiquidity: template.anchorLiquidity,
    });
  });

  test("the checkpoints are 256-bit numbers, lowest byte first", () => {
    const data = blank("Position", DAMM_POSITION_SIZE);
    const a = offsetOf("Position", "fee_a_per_token_checkpoint");
    const b = offsetOf("Position", "fee_b_per_token_checkpoint");
    data[a] = 1;
    data[b + 31] = 0x80;
    const position = decodeDammPosition(data);
    expect(position.feeAPerTokenCheckpoint).toBe(1n);
    expect(position.feeBPerTokenCheckpoint).toBe(1n << 255n);
    // Each checkpoint's 32 bytes, and no byte of its neighbors.
    data.fill(0xff, a, a + 32);
    data.fill(0, b, b + 32);
    expect(decodeDammPosition(data).feeAPerTokenCheckpoint).toBe(
      (1n << 256n) - 1n
    );
    expect(decodeDammPosition(data).feeBPerTokenCheckpoint).toBe(0n);
  });

  test("anything but a position account is refused", () => {
    expect(() =>
      decodeDammPosition(blank("Position", DAMM_POSITION_SIZE))
    ).not.toThrow();
    expect(() => decodeDammPosition(blank("Pool", DAMM_POSITION_SIZE))).toThrow(
      "Not a DAMM v2 position account"
    );
    expect(() =>
      decodeDammPosition(blank("Position", DAMM_POSITION_SIZE + 1))
    ).toThrow("Not a DAMM v2 position account");
  });
});

describe("marketCapLamports", () => {
  test("the starting price is the starting market cap, rounded down", () => {
    const m0 = template.startingMarketCap;
    const atStart = marketCapLamports(template.sqrtMinPrice, TOTAL_SUPPLY);
    // The stored price is a floor, so the market cap is a lamport short at most.
    expect(atStart <= m0 && m0 - atStart <= 1n).toBe(true);
    // Twice the sqrt price is four times the market cap.
    const doubled = marketCapLamports(2n * template.sqrtMinPrice, TOTAL_SUPPLY);
    expect(doubled <= 4n * m0 && 4n * m0 - doubled <= 4n).toBe(true);
  });
});
