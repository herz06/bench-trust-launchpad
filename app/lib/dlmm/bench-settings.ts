/**
 * Bench's DLMM Pro settings as its program reads them (`["dlmm_settings"]`;
 * anchor/programs/bench/src/instructions/dlmm/settings.rs), for the launcher
 * and for the admin's scripts: whether they are complete and match today's
 * starting market cap, and the four values `set_dlmm_template` takes. The
 * program makes the same checks and refuses anything else; these let Bench
 * say why before anything is sent. Bench's pools are launch pools, so the
 * settings name no config of Meteora's.
 *
 * No server-only code: the scripts run it under plain Bun.
 */
import {
  MAX_DLMM_ORDER_LAMPORTS,
  type DlmmSettings,
} from "../../generated/bench";
import { dlmmLaunchTemplate, type DlmmLaunchTemplate } from "./launch-template";
import { inPoolBitmap } from "./ticks";

/** The size of a pull's temporary order the build decided on (2026-11-20): 0.001 SOL. */
export const DLMM_ORDER_LAMPORTS = 1_000_000n;

/**
 * Whether a DLMM Pro launch can run on these settings, as the program
 * decides it (`DlmmSettings::has_template`; `set_launch_amm` and
 * `dlmm_create_pool` both ask):
 * - "no-settings": the account doesn't exist yet;
 * - "no-template": no DLMM Pro template is set;
 * - "stale": the template was set for another starting market cap than
 *   today's (`DlmmTemplateStale`): it has to be set again;
 * - "ready".
 *
 * A token whose first step already ran doesn't need its settings any more:
 * its second step takes everything from the token's own record.
 */
export type DlmmSettingsReadiness =
  "ready" | "no-settings" | "no-template" | "stale";

export function dlmmSettingsReadiness(
  settings: Pick<DlmmSettings, "startingMarketCap" | "floorSqrtPrice"> | null,
  startingMarketCap: bigint
): DlmmSettingsReadiness {
  if (!settings) return "no-settings";
  if (settings.startingMarketCap === 0n || settings.floorSqrtPrice === 0n)
    return "no-template";
  if (settings.startingMarketCap !== startingMarketCap) return "stale";
  return "ready";
}

/** What `set_dlmm_template` takes, and what follows from it. */
export type DlmmTemplateArguments = {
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
 * The template's four values for a starting market cap of
 * `startingMarketCap` lamports (the global settings' M0) in pools of
 * `tickSpacing`, with a pull's order of `orderLamports`. Throws for what the
 * program would refuse (`InvalidDlmmTemplate`): a template
 * `dlmmLaunchTemplate` refuses, tick arrays that aren't two different ones
 * of the pool's own bitmap, an order outside 1 lamport to
 * MAX_DLMM_ORDER_LAMPORTS, or one too small to sell a base unit into.
 */
export function dlmmTemplateArguments(input: {
  startingMarketCap: bigint;
  tickSpacing: number;
  orderLamports?: bigint;
}): DlmmTemplateArguments {
  const orderLamports = input.orderLamports ?? DLMM_ORDER_LAMPORTS;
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
  if (orderLamports < 1n || orderLamports > MAX_DLMM_ORDER_LAMPORTS)
    throw new Error(
      `A pull's order is from 1 to ${MAX_DLMM_ORDER_LAMPORTS} lamports`
    );
  const price = template.floorSqrtPrice * template.floorSqrtPrice;
  const orderSaleTokens = (orderLamports << 128n) / price / 2n;
  if (orderSaleTokens < 1n)
    throw new Error("The order is too small to sell a base unit into");
  return {
    tickSpacing: template.tickSpacing,
    floorTick: template.floorTick,
    feeSqrtPriceStepBps: template.feeSqrtPriceStepBps,
    orderLamports,
    orderSaleTokens,
    template,
  };
}
