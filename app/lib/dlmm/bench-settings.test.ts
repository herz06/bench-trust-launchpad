/**
 * Bench's DLMM Pro settings (bench-settings.ts): readiness as the program
 * decides it, the template's values, and the config account's checks. No
 * network:
 *   bun test --conditions=react-server app/lib/dlmm/bench-settings.test.ts
 */
import { describe, expect, test } from "bun:test";
import { address, getAddressEncoder, type Address } from "@solana/kit";
import { MAX_DLMM_ORDER_LAMPORTS } from "../../generated/bench";
import { DLMM_DYNAMIC_CONFIG_SIZE } from "./accounts";
import {
  DLMM_ORDER_LAMPORTS,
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
const UNSET = address("11111111111111111111111111111111");
const CONFIG = address("ARbdPnMVoY3utELPdWxeUfVEdpQV7hoBPZrCqMSBU2ih");
/** Bench's devnet program's `["dlmm_pool_creator"]` (docs/dlmm-pro.md, section 5). */
const POOL_CREATOR = address("DSkkQD2ZyLwz39Ek36CRHrjsnQxBR95BUN6q41ME3Kj6");
const SOMEONE = address("9wvkEK7qnaD9KccWaqdoQKQW89yQieHHEHXBaaFFKpy");

describe("whether a DLMM Pro launch can run on the settings", () => {
  const set = {
    config: CONFIG,
    startingMarketCap: 100n * SOL,
    floorSqrtPrice: 1_273_057_583_493_198_633n,
  };
  test("as the program decides it, in its order", () => {
    expect(dlmmSettingsReadiness(null, 100n * SOL)).toBe("no-settings");
    expect(dlmmSettingsReadiness({ ...set, config: UNSET }, 100n * SOL)).toBe(
      "no-config"
    );
    expect(
      dlmmSettingsReadiness({ ...set, startingMarketCap: 0n }, 100n * SOL)
    ).toBe("no-template");
    expect(
      dlmmSettingsReadiness({ ...set, floorSqrtPrice: 0n }, 100n * SOL)
    ).toBe("no-template");
    expect(dlmmSettingsReadiness(set, 50n * SOL)).toBe("stale");
    expect(dlmmSettingsReadiness(set, 100n * SOL)).toBe("ready");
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
      tickSpacing: values.tickSpacing,
      floorTick: values.floorTick,
      feeSqrtPriceStepBps: values.feeSqrtPriceStepBps,
      orderLamports: values.orderLamports,
      orderSaleTokens: values.orderSaleTokens,
      snapped: values.template.snappedStartingMarketCap,
    }).toEqual({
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

describe("Bench's DLMM Pro config, checked before it is set", () => {
  /** A dynamic config's bytes: its discriminator, index 0, and `creator` at bytes 24 to 56. */
  const configBytes = (creator: Address = POOL_CREATOR) => {
    const data = new Uint8Array(DLMM_DYNAMIC_CONFIG_SIZE);
    data.set(DYNAMIC_CONFIG_DISCRIMINATOR, 0);
    data.set(getAddressEncoder().encode(creator), 24);
    return data;
  };
  test("DLMM Pro's dynamic config naming Bench's program address passes", () => {
    expect(
      dlmmConfigProblem(
        { owner: DLMM_PRO_PROGRAM_ADDRESS, data: configBytes() },
        POOL_CREATOR
      )
    ).toBeNull();
  });
  test("anything else is refused, with the reason", () => {
    expect(dlmmConfigProblem(null, POOL_CREATOR)).toContain("no account");
    expect(
      dlmmConfigProblem({ owner: SOMEONE, data: configBytes() }, POOL_CREATOR)
    ).toContain("isn't DLMM Pro's");
    expect(
      dlmmConfigProblem(
        {
          owner: DLMM_PRO_PROGRAM_ADDRESS,
          data: configBytes().slice(0, 40),
        },
        POOL_CREATOR
      )
    ).toContain("isn't a DLMM Pro dynamic config");
    expect(
      dlmmConfigProblem(
        {
          owner: DLMM_PRO_PROGRAM_ADDRESS,
          data: new Uint8Array(DLMM_DYNAMIC_CONFIG_SIZE),
        },
        POOL_CREATOR
      )
    ).toContain("isn't a DLMM Pro dynamic config");
    expect(
      dlmmConfigProblem(
        { owner: DLMM_PRO_PROGRAM_ADDRESS, data: configBytes(SOMEONE) },
        POOL_CREATOR
      )
    ).toContain("pool creator");
  });
});
