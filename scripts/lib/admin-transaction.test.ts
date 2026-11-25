/**
 * What the admin scripts say about Bench's DLMM Pro settings
 * (admin-transaction.ts): whether they hold a template, as
 * scripts/open-launches.ts and freeze-template.ts ask before they send
 * anything, and the settings as the scripts print them. No network:
 *   bun test --conditions=react-server scripts/lib/admin-transaction.test.ts
 */
import { describe, expect, test } from "bun:test";
import {
  getDlmmSettingsDecoder,
  getDlmmSettingsEncoder,
  type DlmmSettings,
} from "../../app/generated/bench";
import { dlmmTemplateArguments } from "../../app/lib/dlmm/bench-settings";
import { dlmmSettingsOutput, templateProblem } from "./admin-transaction";

const SOL = 1_000_000_000n;
const M0 = 100n * SOL;

/** The settings account as `set_dlmm_template` leaves it for `startingMarketCap` at tick spacing 32. */
function settingsFor(startingMarketCap: bigint): DlmmSettings {
  const values = dlmmTemplateArguments({ startingMarketCap, tickSpacing: 32 });
  return getDlmmSettingsDecoder().decode(
    getDlmmSettingsEncoder().encode({
      startingMarketCap,
      tickSpacing: values.tickSpacing,
      floorTick: values.floorTick,
      topTick: values.template.topTick,
      floorSqrtPrice: values.template.floorSqrtPrice,
      targetIncreaseBps: values.template.targetIncreaseBps,
      feeSqrtPriceStepBps: values.feeSqrtPriceStepBps,
      orderLamports: values.orderLamports,
      orderSaleTokens: values.orderSaleTokens,
      floorArrayIndex: values.template.floorTickArrayIndex,
      topArrayIndex: values.template.topTickArrayIndex,
      bump: 255,
      reserved: new Uint8Array(64),
    })
  );
}

describe("whether the template's switches can run on the settings", () => {
  test("with a template they can, whatever its starting market cap: nothing else is asked", () => {
    expect(templateProblem(settingsFor(M0))).toBeNull();
    expect(templateProblem(settingsFor(50n * SOL))).toBeNull();
  });

  test("refused, as the program refuses, with the script to run first: no settings, no template", () => {
    const set = settingsFor(M0);
    expect(templateProblem(null)).toBe(
      "there are no DLMM Pro settings yet: run scripts/set-dlmm-template.ts first"
    );
    for (const unset of [{ startingMarketCap: 0n }, { floorSqrtPrice: 0n }])
      expect(templateProblem({ ...set, ...unset })).toBe(
        "the template isn't set: run scripts/set-dlmm-template.ts first"
      );
  });
});

describe("the DLMM Pro settings as the scripts print them", () => {
  test("the template with whether a launch could run on it today; bigints as strings", () => {
    expect(dlmmSettingsOutput(settingsFor(M0))).toEqual({
      readiness: "ready",
      templateFor: "100000000000",
      tickSpacing: 32,
      floorTick: -53_472,
      topTick: 443_616,
      floorSqrtPrice: "1273057583493198633",
      feeSqrtPriceStepBps: 15_968,
      orderLamports: "1000000",
      orderSaleTokens: "104981639",
      tickArrays: [-14, 108],
    });
  });

  test("without settings: that alone", () => {
    expect(dlmmSettingsOutput(null)).toEqual({
      readiness: "no-settings",
    });
  });

  test("it prints as JSON, as the scripts print it: no bigint is left in it", () => {
    const output = dlmmSettingsOutput(settingsFor(M0));
    expect(JSON.parse(JSON.stringify(output))).toEqual(output);
  });
});
