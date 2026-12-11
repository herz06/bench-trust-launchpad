/**
 * Everything program.ts copies from Meteora DLMM Pro, held against where it
 * was copied from: the interface file (anchor/idls/dlmm_pro.json, the one
 * inside @meteora-ag/dlmm-pro-sdk 0.2.0-rc.0) and, for
 * what that file doesn't say, the SDK's own constants as
 * spike/scripts/22-dlmm-vectors.ts wrote them down. No network:
 *   bun test --conditions=react-server app/lib/dlmm
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import {
  BITMAP_SIZE,
  CIRCUIT_BREAKER_DISCRIMINATOR,
  DLMM_ACTION_DISABLED,
  DLMM_AMOUNT_IS_ZERO,
  DLMM_EVENT_AUTHORITY_ADDRESS,
  DLMM_EXCEEDED_SLIPPAGE,
  DLMM_INVALID_ACTIVATION_ACCESS,
  DLMM_LAUNCH_POOL_SEED,
  DLMM_LIQUIDITY_IS_ZERO,
  DLMM_NOT_CONSUMING_FULL_AMOUNT_IN,
  DLMM_NOTHING_FILLED,
  DLMM_POOL_AUTHORITY_ADDRESS,
  DLMM_PRO_ERRORS,
  DLMM_PRO_PROGRAM_ADDRESS,
  DYNAMIC_CONFIG_DISCRIMINATOR,
  EVENT_TAG,
  EVT_POOL_UPDATE_DISCRIMINATOR,
  EVT_SWAP_DISCRIMINATOR,
  FEE_DENOMINATOR,
  HOST_FEE_BPS,
  INITIALIZE_LAUNCH_POOL_DISCRIMINATOR,
  INITIALIZE_POOL_WITH_DYNAMIC_CONFIG_DISCRIMINATOR,
  LIMIT_ORDER_PROTOCOL_FEE_BPS,
  MAX_BASIS_POINT,
  MAX_FEE_NUMERATOR,
  MAX_SQRT_PRICE,
  MAX_TICK,
  MAX_TICK_SPACING,
  MEMO_PROGRAM_ADDRESS,
  MIN_SQRT_PRICE,
  MIN_TICK,
  MM_LAUNCH_POOL_PROTOCOL_FEE_BPS,
  MM_PROTOCOL_FEE_BPS,
  POOL_DISCRIMINATOR,
  POOL_TYPE_DYNAMIC,
  POOL_TYPE_LAUNCH,
  POOL_TYPE_STATIC,
  POSITION_ARRAY_DISCRIMINATOR,
  SWAP_DISCRIMINATOR,
  SWAP_PARTIAL_FILL_DISCRIMINATOR,
  TICKS_PER_ARRAY,
  TICK_ARRAY_DISCRIMINATOR,
  dlmmProErrorName,
  hasDiscriminator,
} from "./program";
import { INTERFACE_FILE, constantOf, discriminatorOf } from "./test-interface";
import { VECTORS, fromHex } from "./test-pools";

describe("what program.ts copies from DLMM Pro's interface file", () => {
  test("the vectors were written from this interface file, by SDK 0.2.0-rc.0", () => {
    // The script that wrote them checked that the file is the SDK's own,
    // byte for byte, and wrote its hash down.
    const file = readFileSync(
      new URL("../../../anchor/idls/dlmm_pro.json", import.meta.url)
    );
    expect(createHash("sha256").update(file).digest("hex")).toBe(
      VECTORS.interfaceFileSha256
    );
    expect(VECTORS.sdk).toBe("@meteora-ag/dlmm-pro-sdk 0.2.0-rc.0");
    expect(VECTORS.program).toBe(INTERFACE_FILE.address);
  });

  test("the program and the two addresses its swap names", () => {
    expect(DLMM_PRO_PROGRAM_ADDRESS as string).toBe(INTERFACE_FILE.address);
    const swap = INTERFACE_FILE.instructions.find(
      (instruction) => instruction.name === "swap"
    )!;
    const fixed = (name: string) =>
      (swap.accounts as { name: string; address?: string }[]).find(
        (account) => account.name === name
      )!.address;
    expect(DLMM_POOL_AUTHORITY_ADDRESS as string).toBe(
      fixed("pool_authority")!
    );
    expect(MEMO_PROGRAM_ADDRESS as string).toBe(fixed("memo_program")!);
  });

  test("the event authority is the one in the SDK's own swap", () => {
    // The interface file names the account and gives it no address;
    // addresses.test.ts derives it as well.
    expect(DLMM_EVENT_AUTHORITY_ADDRESS as string).toBe(
      VECTORS.addresses.eventAuthority
    );
    expect(DLMM_POOL_AUTHORITY_ADDRESS as string).toBe(
      VECTORS.addresses.poolAuthority
    );
  });

  test("the discriminators", () => {
    expect([...POOL_DISCRIMINATOR]).toEqual(
      discriminatorOf("accounts", "Pool")
    );
    expect([...POSITION_ARRAY_DISCRIMINATOR]).toEqual(
      discriminatorOf("accounts", "PositionArray")
    );
    expect([...TICK_ARRAY_DISCRIMINATOR]).toEqual(
      discriminatorOf("accounts", "TickArray")
    );
    expect([...DYNAMIC_CONFIG_DISCRIMINATOR]).toEqual(
      discriminatorOf("accounts", "DynamicConfig")
    );
    expect([...SWAP_DISCRIMINATOR]).toEqual(
      discriminatorOf("instructions", "swap")
    );
    expect([...INITIALIZE_LAUNCH_POOL_DISCRIMINATOR]).toEqual(
      discriminatorOf("instructions", "initialize_launch_pool")
    );
    expect([...INITIALIZE_POOL_WITH_DYNAMIC_CONFIG_DISCRIMINATOR]).toEqual(
      discriminatorOf("instructions", "initialize_pool_with_dynamic_config")
    );
    expect([...EVT_SWAP_DISCRIMINATOR]).toEqual(
      discriminatorOf("events", "EvtSwap")
    );
    expect([...SWAP_PARTIAL_FILL_DISCRIMINATOR]).toEqual(
      discriminatorOf("instructions", "swap_partial_fill")
    );
    expect([...EVT_POOL_UPDATE_DISCRIMINATOR]).toEqual(
      discriminatorOf("events", "EvtPoolUpdate")
    );
    expect([...CIRCUIT_BREAKER_DISCRIMINATOR]).toEqual(
      discriminatorOf("accounts", "CircuitBreaker")
    );
  });

  test("the instruction that creates a launch pool, as the SDK's client built it", () => {
    // The whole call for each planned pool (pool.initializeLaunchPool, both
    // of the payer's proof accounts named): it begins with the tag, and it
    // names the two addresses every pool shares, as the swap does.
    const described = INTERFACE_FILE.instructions.find(
      (instruction) => instruction.name === "initialize_launch_pool"
    )!;
    for (const created of VECTORS.launchPools) {
      const data = fromHex(created.instructionData);
      expect([...data.subarray(0, 8)]).toEqual([
        ...INITIALIZE_LAUNCH_POOL_DISCRIMINATOR,
      ]);
      expect(hasDiscriminator(data, INITIALIZE_LAUNCH_POOL_DISCRIMINATOR)).toBe(
        true
      );
      expect(hasDiscriminator(data, SWAP_DISCRIMINATOR)).toBe(false);
      // Its accounts are the interface file's, in the file's order.
      expect(
        created.instructionAccounts.map((account) => account.name)
      ).toEqual(described.accounts.map((account) => account.name));
      const named = (name: string) =>
        created.instructionAccounts.find((account) => account.name === name)!;
      expect(named("pool_authority").address).toBe(
        DLMM_POOL_AUTHORITY_ADDRESS as string
      );
      expect(named("event_authority").address).toBe(
        DLMM_EVENT_AUTHORITY_ADDRESS as string
      );
      expect(named("program").address).toBe(DLMM_PRO_PROGRAM_ADDRESS as string);
      // Nobody signs but the payer.
      expect(
        created.instructionAccounts
          .filter((account) => account.signer)
          .map((account) => account.name)
      ).toEqual(["payer"]);
    }
    expect(VECTORS.launchPools).toHaveLength(2);
  });

  test("Anchor's event tag is sha256('anchor:event'), its first 8 bytes backwards", () => {
    const hash = createHash("sha256").update("anchor:event").digest();
    expect([...EVENT_TAG]).toEqual([...hash.subarray(0, 8)].reverse());
    // As Bench's own program writes its events too (app/lib/chain/self-calls.ts).
    expect([...EVENT_TAG]).toEqual([228, 69, 165, 46, 81, 203, 154, 29]);
  });

  test("the constants", () => {
    expect(FEE_DENOMINATOR).toBe(BigInt(constantOf("FEE_DENOMINATOR")));
    expect(MAX_FEE_NUMERATOR).toBe(BigInt(constantOf("MAX_FEE_NUMERATOR")));
    expect(MAX_BASIS_POINT).toBe(BigInt(constantOf("MAX_BASIS_POINT")));
    expect(MM_PROTOCOL_FEE_BPS).toBe(BigInt(constantOf("MM_PROTOCOL_FEE_BPS")));
    expect(MM_LAUNCH_POOL_PROTOCOL_FEE_BPS).toBe(
      BigInt(constantOf("MM_LAUNCH_POOL_PROTOCOL_FEE_BPS"))
    );
    expect(HOST_FEE_BPS).toBe(BigInt(constantOf("HOST_FEE_BPS")));
    expect(LIMIT_ORDER_PROTOCOL_FEE_BPS).toBe(
      BigInt(constantOf("LIMIT_ORDER_PROTOCOL_FEE_BPS"))
    );
    expect(MIN_SQRT_PRICE).toBe(BigInt(constantOf("MIN_SQRT_PRICE")));
    expect(MAX_SQRT_PRICE).toBe(BigInt(constantOf("MAX_SQRT_PRICE")));
    expect(MAX_TICK_SPACING).toBe(Number(constantOf("MAX_TICK_SPACING")));
    expect(TICKS_PER_ARRAY).toBe(Number(constantOf("MAX_TICKS_PER_ARRAY_U64")));
    expect(BITMAP_SIZE).toBe(Number(constantOf("BITMAP_SIZE")));
  });

  test("the constants the interface file doesn't have are the SDK's", () => {
    const { constants } = VECTORS;
    expect(MIN_TICK).toBe(constants.minTickId);
    expect(MAX_TICK).toBe(constants.maxTickId);
    // And what it does have, the SDK reads the same.
    expect(MIN_SQRT_PRICE).toBe(BigInt(constants.minSqrtPrice));
    expect(MAX_SQRT_PRICE).toBe(BigInt(constants.maxSqrtPrice));
    expect(FEE_DENOMINATOR).toBe(BigInt(constants.feeDenominator));
    expect(MAX_FEE_NUMERATOR).toBe(BigInt(constants.maxFeeNumerator));
    expect(HOST_FEE_BPS).toBe(BigInt(constants.hostFeeBps));
    expect(MM_PROTOCOL_FEE_BPS).toBe(BigInt(constants.mmProtocolFeeBps));
    expect(MM_LAUNCH_POOL_PROTOCOL_FEE_BPS).toBe(
      BigInt(constants.mmLaunchPoolProtocolFeeBps)
    );
    expect(TICKS_PER_ARRAY).toBe(constants.maxTicksPerArray);
    expect(BITMAP_SIZE).toBe(constants.bitmapSize);
    expect(MAX_TICK_SPACING).toBe(constants.maxTickSpacing);
  });

  test("the kinds of pool are the SDK's PoolType, and a launch pool's seed the one its deriveLaunchPool uses", () => {
    const { constants } = VECTORS;
    expect(POOL_TYPE_STATIC).toBe(constants.poolTypeStatic);
    expect(POOL_TYPE_DYNAMIC).toBe(constants.poolTypeDynamic);
    expect(POOL_TYPE_LAUNCH).toBe(constants.poolTypeLaunchPool);
    expect(
      new Set([POOL_TYPE_STATIC, POOL_TYPE_DYNAMIC, POOL_TYPE_LAUNCH]).size
    ).toBe(3);
    // The SDK doesn't export the seed's text: the script that wrote the
    // vectors held this text to every launch pool the SDK derived, and
    // addresses.test.ts derives each of them with it.
    expect(DLMM_LAUNCH_POOL_SEED).toBe(constants.launchPoolSeed);
  });

  test("every error, with its code, its name and the program's words", () => {
    expect(DLMM_PRO_ERRORS).toEqual(
      INTERFACE_FILE.errors.map((error) => ({
        code: error.code,
        name: error.name,
        message: error.msg,
      })) as typeof DLMM_PRO_ERRORS
    );
    // 51 before DLMM Pro 0.2.0, which added 6051 to 6055.
    expect(DLMM_PRO_ERRORS).toHaveLength(56);
    for (const error of INTERFACE_FILE.errors)
      expect(dlmmProErrorName(error.code) as string).toBe(error.name);
    expect(dlmmProErrorName(6053)).toBe("ActionDisabled");
    expect(dlmmProErrorName(5999)).toBeNull();
    expect(dlmmProErrorName(6056)).toBeNull();
    expect(dlmmProErrorName(0)).toBeNull();
  });

  test("the errors a trade can meet", () => {
    expect(dlmmProErrorName(DLMM_EXCEEDED_SLIPPAGE)).toBe("ExceededSlippage");
    expect(dlmmProErrorName(DLMM_NOT_CONSUMING_FULL_AMOUNT_IN)).toBe(
      "NotConsumingFullAmountIn"
    );
    expect(dlmmProErrorName(DLMM_LIQUIDITY_IS_ZERO)).toBe("LiquidityIsZero");
    expect(dlmmProErrorName(DLMM_AMOUNT_IS_ZERO)).toBe("AmountIsZero");
    expect(dlmmProErrorName(DLMM_INVALID_ACTIVATION_ACCESS)).toBe(
      "InvalidActivationAccess"
    );
    expect(dlmmProErrorName(DLMM_NOTHING_FILLED)).toBe("NothingFilled");
    expect(dlmmProErrorName(DLMM_ACTION_DISABLED)).toBe("ActionDisabled");
  });
});

describe("hasDiscriminator", () => {
  test("the data begins with it, and is long enough to", () => {
    const pool = new Uint8Array([...POOL_DISCRIMINATOR, 1, 2, 3]);
    expect(hasDiscriminator(pool, POOL_DISCRIMINATOR)).toBe(true);
    expect(hasDiscriminator(pool, TICK_ARRAY_DISCRIMINATOR)).toBe(false);
    expect(hasDiscriminator(pool.subarray(0, 7), POOL_DISCRIMINATOR)).toBe(
      false
    );
    expect(hasDiscriminator(new Uint8Array(0), POOL_DISCRIMINATOR)).toBe(false);
  });
});
