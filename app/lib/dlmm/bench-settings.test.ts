/**
 * Bench's DLMM Pro settings (bench-settings.ts): readiness as the program
 * decides it, Bench's config as the program checks it, and the template's
 * values. No network:
 *   bun test --conditions=react-server app/lib/dlmm/bench-settings.test.ts
 */
import { describe, expect, test } from "bun:test";
import {
  address,
  getAddressEncoder,
  getU128Encoder,
  getU16Encoder,
  getU64Encoder,
  type Address,
} from "@solana/kit";
import { MAX_DLMM_ORDER_LAMPORTS } from "../../generated/bench";
import { MAX_STARTING_MARKET_CAP, startingSqrtPrice } from "../launch-template";
import { DLMM_DYNAMIC_CONFIG_SIZE, decodeDlmmDynamicConfig } from "./accounts";
import {
  DLMM_ORDER_LAMPORTS,
  dlmmConfigOf,
  dlmmConfigProblem,
  dlmmSettingsReadiness,
  dlmmTemplateArguments,
} from "./bench-settings";
import {
  DLMM_PRO_PROGRAM_ADDRESS,
  DYNAMIC_CONFIG_DISCRIMINATOR,
} from "./program";
import { VECTORS } from "./test-pools";

const SOL = 1_000_000_000n;

describe("whether a DLMM Pro launch can run on the settings", () => {
  // The template's two values the program reads for it
  // (`DlmmSettings::has_template`). Bench's config is set apart from it
  // (dlmmConfigOf, below): the program refuses a first step without one
  // (`DlmmConfigNotSet`).
  const set = {
    startingMarketCap: 100n * SOL,
    floorSqrtPrice: 1_273_057_583_493_198_633n,
  };
  test("as the program decides it, in its order", () => {
    expect(dlmmSettingsReadiness(null)).toBe("no-settings");
    expect(dlmmSettingsReadiness({ ...set, startingMarketCap: 0n })).toBe(
      "no-template"
    );
    expect(dlmmSettingsReadiness({ ...set, floorSqrtPrice: 0n })).toBe(
      "no-template"
    );
    expect(dlmmSettingsReadiness(set)).toBe("ready");
  });
});

describe("Bench's config (dlmmConfigProblem, dlmmConfigOf)", () => {
  /** The program's PDA `["dlmm_pool_creator"]`, and Bench's config on mainnet and devnet. */
  const PDA = address("DSkkQD2ZyLwz39Ek36CRHrjsnQxBR95BUN6q41ME3Kj6");
  const CONFIG = address("DezmP9W5pnzwjCCRmeH4XkBbnYbEfBBx6tZRbUhXbnv2");
  const OTHER = address("11111111111111111111111111111112");
  /** A dynamic config's 88 bytes as DLMM Pro lays them out (accounts.test.ts holds the layout to the SDK's): number 3031 of `authority`. */
  const configBytes = (
    authority: Address = PDA,
    permission = 0n,
    partnerFeeBps = 0
  ) => {
    const data = new Uint8Array(DLMM_DYNAMIC_CONFIG_SIZE);
    data.set(DYNAMIC_CONFIG_DISCRIMINATOR, 0);
    data.set(getU64Encoder().encode(3031n), 8);
    data.set(getAddressEncoder().encode(authority), 24);
    data.set(getU128Encoder().encode(permission), 56);
    data.set(getU16Encoder().encode(partnerFeeBps), 72);
    return data;
  };
  const ours: { owner: Address; data: Uint8Array } = {
    owner: DLMM_PRO_PROGRAM_ADDRESS,
    data: configBytes(),
  };
  const problem = (edit: Partial<typeof ours>) =>
    dlmmConfigProblem({ ...ours, ...edit }, PDA);

  test("Bench's config as Meteora created it: DLMM Pro's, a dynamic config of the program's PDA, no permission, no partner share", () => {
    expect(decodeDlmmDynamicConfig(ours.data)).toEqual({
      index: 3031n,
      poolCreatorAuthority: PDA,
      permission: 0n,
      partnerFeeBps: 0,
    });
    expect(dlmmConfigProblem(ours, PDA)).toBeNull();
    // A longer account is read as the program reads it: its first 88 bytes.
    expect(
      problem({ data: Uint8Array.from([...configBytes(), 0, 0]) })
    ).toBeNull();
  });

  test("anything else is refused as the program refuses it (`InvalidDlmmConfig`), with the reason", () => {
    expect(dlmmConfigProblem(null, PDA)).toBe("nothing lives at that address");
    expect(problem({ owner: OTHER })).toBe(
      "the account there isn't DLMM Pro's"
    );
    // Another kind of DLMM Pro's account, or part of a config.
    const otherKind = configBytes();
    otherKind[0] ^= 1;
    for (const data of [otherKind, configBytes().subarray(0, 87)])
      expect(problem({ data })).toBe(
        "the account there isn't a dynamic config of DLMM Pro's"
      );
    // A config for another pool creator: anyone else's, or nobody's.
    expect(problem({ data: configBytes(OTHER) })).toBe(
      `its pool creator authority is ${OTHER}, not the program's PDA ${PDA}`
    );
    expect(problem({ data: configBytes(PDA, 1n << 100n) })).toBe(
      `it carries a permission (${1n << 100n})`
    );
    expect(problem({ data: configBytes(PDA, 0n, 2_000) })).toBe(
      "it gives a partner 2000 bps of Meteora's part of each fee"
    );
  });

  test("the config the settings name, or none while they hold 32 zero bytes", () => {
    expect(dlmmConfigOf(null)).toBeNull();
    expect(
      dlmmConfigOf({ poolConfig: address("11111111111111111111111111111111") })
    ).toBeNull();
    expect(dlmmConfigOf({ poolConfig: CONFIG })).toBe(CONFIG);
  });
});

describe("the template's values", () => {
  test("the planned template: 100 SOL at tick spacing 32 with an order of 0.001 SOL", () => {
    const values = dlmmTemplateArguments({
      startingMarketCap: 100n * SOL,
      tickSpacing: 32,
    });
    expect(values.orderLamports).toBe(DLMM_ORDER_LAMPORTS);
    expect({
      startingMarketCap: values.startingMarketCap,
      startingSqrtPrice: values.startingSqrtPrice,
      tickSpacing: values.tickSpacing,
      floorTick: values.floorTick,
      feeSqrtPriceStepBps: values.feeSqrtPriceStepBps,
      orderLamports: values.orderLamports,
      orderSaleTokens: values.orderSaleTokens,
      snapped: values.template.snappedStartingMarketCap,
    }).toEqual({
      startingMarketCap: 100n * SOL,
      // floor(sqrt(100 SOL * 2^128 / supply)), worked out apart from this
      // code: what `set_dlmm_template` takes as the exact starting price.
      startingSqrtPrice: 1_272_946_276_726_963_957n,
      tickSpacing: 32,
      floorTick: -53_472,
      feeSqrtPriceStepBps: 15_968,
      orderLamports: 1_000_000n,
      orderSaleTokens: 104_981_639n,
      snapped: 100_017_488_818n,
    });
  });

  test("the pull's sale for every order size the docs list (docs/dlmm-pro.md, section 2, item 4)", () => {
    const saleOf = (orderLamports: bigint) =>
      dlmmTemplateArguments({
        startingMarketCap: 100n * SOL,
        tickSpacing: 32,
        orderLamports,
      }).orderSaleTokens;
    expect(
      [1n, 100n, 1_000n, 10_000n, 100_000n, 10_000_000n].map(saleOf)
    ).toEqual([
      104n,
      10_498n,
      104_981n,
      1_049_816n,
      10_498_163n,
      1_049_816_399n,
    ]);
  });

  test("every vector template the program takes, and the ones it doesn't", () => {
    for (const vector of VECTORS.templates) {
      const make = () =>
        dlmmTemplateArguments({
          startingMarketCap: BigInt(vector.startingMarketCap),
          tickSpacing: vector.tickSpacing,
        });
      // Tick spacing 1 puts the floor's and the top's tick arrays outside the
      // pool's own bitmap: the program refuses it (docs/dlmm-pro.md, section 2,
      // item 1).
      if (
        vector.floorTickArrayIndex < -512 ||
        vector.topTickArrayIndex >= 512 ||
        vector.floorTickArrayIndex === vector.topTickArrayIndex
      ) {
        expect(make).toThrow();
        continue;
      }
      const values = make();
      expect(values.floorTick).toBe(vector.floorTick);
      expect(values.feeSqrtPriceStepBps).toBe(vector.feeSqrtPriceStepBps);
    }
  });

  test("the exact starting price is the program's for every starting market cap of its own table", () => {
    // anchor/programs/bench/src/fee_schedule.rs, its tests' TEMPLATES:
    // (M0 in lamports, the starting price), from Python's integers.
    for (const [m0, price] of [
      [1_000_000_000n, 127_294_627_672_696_395n],
      [5_000_000_000n, 284_639_440_646_674_991n],
      [49_999_999_999n, 900_108_944_350_802_587n],
      [50_000_000_000n, 900_108_944_359_803_676n],
      [50_000_000_001n, 900_108_944_368_804_766n],
      [1_000_000_000_000n, 4_025_409_573_488_193_887n],
      [10_000_000_000_000n, 12_729_462_767_269_639_577n],
      [97_000_000_000_000n, 39_645_686_483_273_928_714n],
      [2n, 5_692_788_812_933n],
      [1_000_000n, 4_025_409_573_488_193n],
    ] as const)
      expect([m0, startingSqrtPrice(m0)]).toEqual([m0, price]);
  });

  test("the largest starting market cap with a fee step of its own, 97,867.749250274 SOL, and nothing above it", () => {
    expect(MAX_STARTING_MARKET_CAP).toBe(97_867_749_250_274n);
    // (10,000 + 19)^2 * M0 <= 98,240 SOL * 10,000^2, and one lamport more is over.
    const limit = 98_240n * SOL * 100_000_000n;
    expect(10_019n ** 2n * MAX_STARTING_MARKET_CAP <= limit).toBe(true);
    expect(10_019n ** 2n * (MAX_STARTING_MARKET_CAP + 1n) > limit).toBe(true);
    // At tick spacing 256 the program takes it, with the floor at 15,360
    // and a step of 1; one lamport more, or 98,000 SOL, it refuses, with
    // its own reason, before anything is sent.
    const at = (startingMarketCap: bigint) => () =>
      dlmmTemplateArguments({ startingMarketCap, tickSpacing: 256 });
    expect({
      floorTick: at(MAX_STARTING_MARKET_CAP)().floorTick,
      step: at(MAX_STARTING_MARKET_CAP)().feeSqrtPriceStepBps,
    }).toEqual({ floorTick: 15_360, step: 1 });
    for (const over of [MAX_STARTING_MARKET_CAP + 1n, 98_000n * SOL])
      expect(at(over)).toThrow(
        "leaves the fee's schedule no step of its own: the program refuses it (InvalidDlmmTemplate)"
      );
  });

  test("a floor so far below the grid's top that the pool's target leaves 64 bits is refused: 2 lamports is no template", () => {
    for (const tickSpacing of [32, 100, 256])
      expect(() =>
        dlmmTemplateArguments({ startingMarketCap: 2n, tickSpacing })
      ).toThrow();
    expect(() =>
      dlmmTemplateArguments({ startingMarketCap: 2n, tickSpacing: 256 })
    ).toThrow("doesn't fit the program's 64 bits");
  });

  test("an order of nothing, or above the most, is refused", () => {
    const make = (orderLamports: bigint) => () =>
      dlmmTemplateArguments({
        startingMarketCap: 100n * SOL,
        tickSpacing: 32,
        orderLamports,
      });
    expect(make(0n)).toThrow();
    expect(make(MAX_DLMM_ORDER_LAMPORTS + 1n)).toThrow();
    expect(make(MAX_DLMM_ORDER_LAMPORTS)).not.toThrow();
  });
});
