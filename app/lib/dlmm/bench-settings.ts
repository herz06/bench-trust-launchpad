/**
 * Bench's DLMM Pro settings as its program reads them (`["dlmm_settings"]`;
 * anchor/programs/bench/src/instructions/dlmm/settings.rs), for the launcher
 * and for the admin's scripts: whether they are complete and match today's
 * starting market cap, the four values `set_dlmm_template` takes, and the
 * checks `set_dlmm_config` makes of a config account. The program makes the
 * same checks and refuses anything else; these let Bench say why before
 * anything is sent.
 *
 * No server-only code: the scripts run it under plain Bun.
 */
import type { Address } from "@solana/kit";
import {
  MAX_DLMM_ORDER_LAMPORTS,
  type DlmmSettings,
} from "../../generated/bench";
import { decodeDlmmDynamicConfig } from "./accounts";
import { dlmmLaunchTemplate, type DlmmLaunchTemplate } from "./launch-template";
import { DLMM_PRO_PROGRAM_ADDRESS, type DlmmAccount } from "./program";
import { inPoolBitmap } from "./ticks";

/** Pubkey::default(), as an unset key reads. */
const UNSET_ADDRESS = "11111111111111111111111111111111" as Address;

/** The size of a pull's temporary order the build decided on (2026-11-20): 0.001 SOL. */
export const DLMM_ORDER_LAMPORTS = 1_000_000n;

/**
 * Whether a DLMM Pro launch can run on these settings, as the program
 * decides it (`DlmmSettings::has_config`, `has_template`; `set_launch_amm`
 * and `dlmm_create_pool` both ask):
 * - "no-settings": the account doesn't exist yet;
 * - "no-config": Bench's DLMM Pro config isn't set;
 * - "no-template": no DLMM Pro template is set;
 * - "stale": the template was set for another starting market cap than
 *   today's (`DlmmTemplateStale`): it has to be set again;
 * - "ready".
 *
 * A token whose first step already ran doesn't need its settings any more:
 * its second step takes everything from the token's own record.
 */
export type DlmmSettingsReadiness =
  "ready" | "no-settings" | "no-config" | "no-template" | "stale";

export function dlmmSettingsReadiness(
  settings: Pick<
    DlmmSettings,
    "config" | "startingMarketCap" | "floorSqrtPrice"
  > | null,
  startingMarketCap: bigint
): DlmmSettingsReadiness {
  if (!settings) return "no-settings";
  if (settings.config === UNSET_ADDRESS) return "no-config";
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

/**
 * Why `account` can't be Bench's DLMM Pro config, in the words of the
 * program's own checks (`set_dlmm_config`: `InvalidDlmmConfig`); null if
 * it can: DLMM Pro's account, a dynamic config, and naming `poolCreator`
 * (the program's `["dlmm_pool_creator"]`) as the only address that may
 * create pools through it.
 */
export function dlmmConfigProblem(
  account: DlmmAccount | null,
  poolCreator: Address
): string | null {
  if (!account) return "There is no account at that address";
  if (account.owner !== DLMM_PRO_PROGRAM_ADDRESS)
    return "The account isn't DLMM Pro's";
  let config;
  try {
    config = decodeDlmmDynamicConfig(account.data);
  } catch {
    return "The account isn't a DLMM Pro dynamic config";
  }
  if (config.poolCreatorAuthority !== poolCreator)
    return "The config doesn't name Bench's program address as its pool creator";
  return null;
}
