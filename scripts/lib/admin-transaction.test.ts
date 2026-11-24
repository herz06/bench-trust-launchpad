/**
 * What the admin scripts say about Bench's DLMM Pro settings
 * (admin-transaction.ts): whether new launches can be switched to DLMM Pro,
 * as scripts/set-launch-amm.ts asks before it sends anything, and the
 * settings as the scripts print them. No network:
 *   bun test --conditions=react-server scripts/lib/admin-transaction.test.ts
 */
import { describe, expect, test } from "bun:test";
import {
  getDlmmSettingsDecoder,
  getDlmmSettingsEncoder,
  type DlmmSettings,
} from "../../app/generated/bench";
import { dlmmTemplateArguments } from "../../app/lib/dlmm/bench-settings";
import { dlmmSettingsOutput, dlmmSwitchProblem } from "./admin-transaction";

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

describe("whether new launches can be switched to DLMM Pro", () => {
  const global = { startingMarketCap: M0 };

  test("with a template for today's starting market cap they can: nothing else is asked", () => {
    expect(dlmmSwitchProblem(settingsFor(M0), global)).toBeNull();
  });

  test("refused, as the program refuses, with the script to run first: no settings, no template, a template for another starting market cap", () => {
    const set = settingsFor(M0);
    expect(dlmmSwitchProblem(null, global)).toBe(
      "there are no DLMM Pro settings yet: run scripts/set-dlmm-template.ts first"
    );
    for (const unset of [{ startingMarketCap: 0n }, { floorSqrtPrice: 0n }])
      expect(dlmmSwitchProblem({ ...set, ...unset }, global)).toBe(
        "the DLMM Pro template isn't set: run scripts/set-dlmm-template.ts first"
      );
    const stale =
      "the DLMM Pro template was set for another starting market cap: run scripts/set-dlmm-template.ts again";
    expect(dlmmSwitchProblem(settingsFor(50n * SOL), global)).toBe(stale);
    // After the admin changed the starting market cap, too.
    expect(dlmmSwitchProblem(set, { startingMarketCap: 50n * SOL })).toBe(
      stale
    );
  });
});

describe("the DLMM Pro settings as the scripts print them", () => {
  test("the template with whether a launch could run on it today; bigints as strings", () => {
    expect(
      dlmmSettingsOutput(settingsFor(M0), { startingMarketCap: M0 })
    ).toEqual({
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
    expect(
      dlmmSettingsOutput(settingsFor(M0), { startingMarketCap: 50n * SOL })
        .readiness
    ).toBe("stale");
  });

  test("without settings: that alone", () => {
    expect(dlmmSettingsOutput(null, { startingMarketCap: M0 })).toEqual({
      readiness: "no-settings",
    });
  });

  test("it prints as JSON, as the scripts print it: no bigint is left in it", () => {
    const output = dlmmSettingsOutput(settingsFor(M0), {
      startingMarketCap: M0,
    });
    expect(JSON.parse(JSON.stringify(output))).toEqual(output);
  });
});
