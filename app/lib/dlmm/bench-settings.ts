/**
 * Bench's DLMM Pro settings as its program reads them (`["dlmm_settings"]`;
 * anchor/programs/bench/src/instructions/dlmm/settings.rs), for the launcher
 * and for the admin's scripts: whether they hold a template, and the six
 * values `set_dlmm_template` takes. They are the only template: the starting
 * market cap is theirs. The program makes the same checks and refuses
 * anything else; these let Bench say why before anything is sent. Bench's
 * pools are launch pools, so the settings name no config of Meteora's.
 *
 * No server-only code: the scripts run it under plain Bun.
 */
import {
  MAX_DLMM_ORDER_LAMPORTS,
  type DlmmSettings,
} from "../../generated/bench";
import { MAX_STARTING_MARKET_CAP, startingSqrtPrice } from "../launch-template";
import { dlmmLaunchTemplate, type DlmmLaunchTemplate } from "./launch-template";
import { MAX_BASIS_POINT } from "./program";
import { inPoolBitmap } from "./ticks";

const U64_MAX = (1n << 64n) - 1n;

/** The size of a pull's temporary order the build decided on (2026-11-20): 0.001 SOL. */
export const DLMM_ORDER_LAMPORTS = 1_000_000n;

/**
 * Whether a DLMM Pro launch can run on these settings, as the program
 * decides it (`DlmmSettings::has_template`; `dlmm_create_pool`,
 * `open_launches` and `freeze_template` ask, and refuse with
 * `LaunchSettingsNotSet`):
 * - "no-settings": the account doesn't exist yet;
 * - "no-template": no template is set;
 * - "ready".
 *
 * A token whose first step already ran doesn't need the settings any more:
 * its second step takes everything from the token's own record.
 */
export type DlmmSettingsReadiness = "ready" | "no-settings" | "no-template";

export function dlmmSettingsReadiness(
  settings: Pick<DlmmSettings, "startingMarketCap" | "floorSqrtPrice"> | null
): DlmmSettingsReadiness {
  if (!settings) return "no-settings";
  if (settings.startingMarketCap === 0n || settings.floorSqrtPrice === 0n)
    return "no-template";
  return "ready";
}

/** What `set_dlmm_template` takes, and what follows from it. */
export type DlmmTemplateArguments = {
  /** M0, in lamports: the settings keep it. */
  startingMarketCap: bigint;
  /** Its exact starting price (`startingSqrtPrice`), which the program checks. */
  startingSqrtPrice: bigint;
  tickSpacing: number;
  floorTick: number;
  feeSqrtPriceStepBps: number;
  orderLamports: bigint;
  /** The base units a pull sells into its order: half of what the order takes at the floor. */
  orderSaleTokens: bigint;
  /** The whole template, for the scripts to print. */
  template: DlmmLaunchTemplate;
};

/**
 * The template's six values for a starting market cap of
 * `startingMarketCap` lamports in pools of `tickSpacing`, with a pull's
 * order of `orderLamports`. Throws for what the program would refuse
 * (`InvalidDlmmTemplate`): a starting market cap above
 * MAX_STARTING_MARKET_CAP, which leaves the fee's schedule no step of its
 * own (`has_fee_step`); a template `dlmmLaunchTemplate` refuses; tick
 * arrays that aren't two different ones of the pool's own bitmap; a floor
 * so far below the grid's top that the closed pool's target, or what the
 * order takes there, doesn't fit the program's 64 bits
 * (`target_increase_bps`, `order_capacity`); an order outside 1 lamport to
 * MAX_DLMM_ORDER_LAMPORTS, or one too small to sell a base unit into.
 */
export function dlmmTemplateArguments(input: {
  startingMarketCap: bigint;
  tickSpacing: number;
  orderLamports?: bigint;
}): DlmmTemplateArguments {
  const orderLamports = input.orderLamports ?? DLMM_ORDER_LAMPORTS;
  if (input.startingMarketCap > MAX_STARTING_MARKET_CAP)
    throw new Error(
      `A starting market cap above ${MAX_STARTING_MARKET_CAP} lamports leaves the fee's schedule no step of its own: the program refuses it (InvalidDlmmTemplate)`
    );
  const template = dlmmLaunchTemplate(
    input.startingMarketCap,
    input.tickSpacing
  );
  if (
    template.floorTickArrayIndex === template.topTickArrayIndex ||
    !inPoolBitmap(template.floorTickArrayIndex) ||
    !inPoolBitmap(template.topTickArrayIndex)
  )
    throw new Error(
      "The floor's and the top's tick arrays must be two different ones in the pool's own bitmap"
    );
  if (
    template.targetIncreaseBps <= MAX_BASIS_POINT ||
    template.targetIncreaseBps > U64_MAX
  )
    throw new Error(
      "The pool's target, the top's price over the floor's, doesn't fit the program's 64 bits"
    );
  if (orderLamports < 1n || orderLamports > MAX_DLMM_ORDER_LAMPORTS)
    throw new Error(
      `A pull's order is from 1 to ${MAX_DLMM_ORDER_LAMPORTS} lamports`
    );
  // What the order takes at the floor, as the program counts it.
  const capacity =
    (orderLamports << 128n) /
    (template.floorSqrtPrice * template.floorSqrtPrice);
  if (capacity > U64_MAX)
    throw new Error(
      "At the floor's price the order takes more base units than the program counts"
    );
  const orderSaleTokens = capacity / 2n;
  if (orderSaleTokens < 1n)
    throw new Error("The order is too small to sell a base unit into");
  return {
    startingMarketCap: input.startingMarketCap,
    startingSqrtPrice: startingSqrtPrice(input.startingMarketCap),
    tickSpacing: template.tickSpacing,
    floorTick: template.floorTick,
    feeSqrtPriceStepBps: template.feeSqrtPriceStepBps,
    orderLamports,
    orderSaleTokens,
    template,
  };
}
