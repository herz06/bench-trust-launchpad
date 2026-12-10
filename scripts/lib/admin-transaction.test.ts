/**
 * What the admin scripts say about Bench's DLMM Pro settings
 * (admin-transaction.ts): whether they hold a template, as
 * scripts/open-launches.ts and freeze-template.ts ask before they send
 * anything, what else opening launches needs, and the settings as the
 * scripts print them. No network:
 *   bun test --conditions=react-server scripts/lib/admin-transaction.test.ts
 */
import { describe, expect, test } from "bun:test";
import type { Address } from "@solana/kit";
import {
  getDlmmSettingsDecoder,
  getDlmmSettingsEncoder,
  type DlmmSettings,
} from "../../app/generated/bench";
import { dlmmTemplateArguments } from "../../app/lib/dlmm/bench-settings";
import { RECORDED_DLMM_CONFIG } from "../../app/lib/server/test-dlmm-launch";
import {
  dlmmSettingsOutput,
  loadAdmin,
  openLaunchesProblem,
  templateProblem,
  ZERO_ADDRESS,
} from "./admin-transaction";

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
      poolConfig: RECORDED_DLMM_CONFIG,
      reserved: new Uint8Array(32),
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

describe("whether launches can open (scripts/open-launches.ts, before it sends or prints anything)", () => {
  const TREASURY = "8dmKfrwCtjBiDE2dfoEUTEhWh6P8kq7FV3PHeB5bMG83" as Address;
  const ready = {
    launchesOpen: false,
    templateFrozen: true,
    treasury: TREASURY,
  };

  test("with a frozen template and a treasury they can", () => {
    expect(openLaunchesProblem(ready, settingsFor(M0))).toBeNull();
  });

  test("a template that isn't frozen is refused, as the program refuses it (TemplateNotFrozen), with the script to run first", () => {
    expect(
      openLaunchesProblem({ ...ready, templateFrozen: false }, settingsFor(M0))
    ).toBe(
      "the template isn't frozen, and the program opens launches only on a frozen template: run scripts/freeze-template.ts first"
    );
  });

  test("the other refusals, each alone: launches open already, no template, no treasury", () => {
    expect(
      openLaunchesProblem({ ...ready, launchesOpen: true }, settingsFor(M0))
    ).toBe("launches are already open");
    expect(openLaunchesProblem(ready, null)).toBe(
      "there are no DLMM Pro settings yet: run scripts/set-dlmm-template.ts first"
    );
    expect(
      openLaunchesProblem(ready, { ...settingsFor(M0), startingMarketCap: 0n })
    ).toBe("the template isn't set: run scripts/set-dlmm-template.ts first");
    expect(
      openLaunchesProblem({ ...ready, treasury: ZERO_ADDRESS }, settingsFor(M0))
    ).toBe("the treasury isn't set: run scripts/set-treasury.ts first");
  });

  test("where several are missing, the one a setup meets first is named", () => {
    const nothing = {
      launchesOpen: false,
      templateFrozen: false,
      treasury: ZERO_ADDRESS,
    };
    // The template before its freeze, the freeze before the treasury.
    expect(openLaunchesProblem(nothing, null)).toBe(
      "there are no DLMM Pro settings yet: run scripts/set-dlmm-template.ts first"
    );
    expect(openLaunchesProblem(nothing, settingsFor(M0))).toStartWith(
      "the template isn't frozen"
    );
    expect(
      openLaunchesProblem({ ...nothing, templateFrozen: true }, settingsFor(M0))
    ).toBe("the treasury isn't set: run scripts/set-treasury.ts first");
    // Open already: nothing else is asked.
    expect(openLaunchesProblem({ ...nothing, launchesOpen: true }, null)).toBe(
      "launches are already open"
    );
  });
});

describe("who an admin script acts for", () => {
  test("in Squads mode the vault, which signs nothing here: no key file is read", async () => {
    const vault = "8dmKfrwCtjBiDE2dfoEUTEhWh6P8kq7FV3PHeB5bMG83" as Address;
    const admin = await loadAdmin({ mode: "squads", vault, rest: [] });
    expect(admin.mode).toBe("squads");
    expect(admin.label).toBe("the vault");
    expect(admin.signer.address).toBe(vault);
    // Nothing that could sign: no key, and no key pair behind the signer.
    expect("key" in admin).toBe(false);
    expect("keyPair" in admin.signer).toBe(false);
  });

  test("with a keypair file's path, that file is the key: one that isn't there is refused without the path's text", async () => {
    let error: unknown;
    try {
      await loadAdmin({
        mode: "key",
        keypairPath: "/nowhere/secret-name-keypair.json",
        rest: [],
      });
    } catch (caught) {
      error = caught;
    }
    expect(String(error)).toContain("The keypair file can't be read (ENOENT)");
    expect(String(error)).not.toContain("secret-name");
  });
});

describe("the DLMM Pro settings as the scripts print them", () => {
  test("the template with whether a launch could run on it today; bigints as strings", () => {
    expect(dlmmSettingsOutput(settingsFor(M0))).toEqual({
      readiness: "ready",
      config: RECORDED_DLMM_CONFIG,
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

  test("settings that name no config yet: said in words", () => {
    expect(
      dlmmSettingsOutput({ ...settingsFor(M0), poolConfig: ZERO_ADDRESS })
    ).toMatchObject({ readiness: "ready", config: "not set" });
  });

  test("it prints as JSON, as the scripts print it: no bigint is left in it", () => {
    const output = dlmmSettingsOutput(settingsFor(M0));
    expect(JSON.parse(JSON.stringify(output))).toEqual(output);
  });
});
