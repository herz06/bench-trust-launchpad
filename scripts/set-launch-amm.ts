/**
 * Sets where new launches go (`set_launch_amm`, signed by the admin): Meteora
 * DAMM v2 or Meteora DLMM Pro (docs/dlmm-pro.md, section 2, item 1). Every
 * token already launched stays on its own AMM; the switch decides both steps
 * of a DLMM Pro launch, so a token whose first step ran while it said DLMM
 * Pro launches on DAMM v2 if it is switched back before the second.
 *
 * DLMM Pro only once Bench's DLMM Pro config and a DLMM Pro template for
 * today's starting market cap are set (set-dlmm-config.ts,
 * set-dlmm-template.ts): the script checks that before sending, and the
 * program refuses otherwise (`LaunchAmmNotReady`).
 *
 *   bun scripts/set-launch-amm.ts <rpc-url> <admin-keypair.json> <damm|dlmm>
 *
 * The keypair file is the admin's; it is read, never printed. The admin pays
 * the fee. Prints the launch settings afterwards.
 */
import { createSolanaRpc } from "@solana/kit";
import {
  AMM_DAMM_V2,
  AMM_DLMM_PRO,
  getSetLaunchAmmInstructionAsync,
} from "../app/generated/bench";
import { dlmmSettingsReadiness } from "../app/lib/dlmm/bench-settings";
import {
  dlmmSettingsOutput,
  launchSettings,
  loadKeypair,
  readDlmmSettings,
  readGlobal,
  readGlobalAsAdmin,
  sendAdminInstruction,
} from "./lib/admin-transaction";

const AMMS: Record<string, number> = {
  damm: AMM_DAMM_V2,
  dlmm: AMM_DLMM_PRO,
};

const [rpcUrl, keypairPath, ammArg] = process.argv.slice(2);
const launchAmm = ammArg === undefined ? undefined : AMMS[ammArg];
if (!rpcUrl || !keypairPath || launchAmm === undefined) {
  console.error(
    "usage: bun scripts/set-launch-amm.ts <rpc-url> <admin-keypair.json> <damm|dlmm>"
  );
  process.exit(1);
}

const rpc = createSolanaRpc(rpcUrl);
const admin = await loadKeypair(keypairPath);
const before = await readGlobalAsAdmin(rpc, admin.address);
const dlmm = await readDlmmSettings(rpc);
if (launchAmm === AMM_DLMM_PRO) {
  // The program's own check, for a clear message up front.
  const readiness = dlmmSettingsReadiness(dlmm, before.data.startingMarketCap);
  if (readiness !== "ready")
    throw new Error(
      {
        "no-settings":
          "there are no DLMM Pro settings yet: run scripts/set-dlmm-config.ts and scripts/set-dlmm-template.ts first",
        "no-config":
          "Bench's DLMM Pro config isn't set: run scripts/set-dlmm-config.ts first",
        "no-template":
          "the DLMM Pro template isn't set: run scripts/set-dlmm-template.ts first",
        stale:
          "the DLMM Pro template was set for another starting market cap: run scripts/set-dlmm-template.ts again",
      }[readiness]
    );
}

const signature = await sendAdminInstruction(
  rpc,
  admin,
  await getSetLaunchAmmInstructionAsync({ admin, launchAmm })
);
const after = await readGlobal(rpc);
if (after.launchAmm !== launchAmm)
  throw new Error(
    `the settings say ${after.launchAmm} after the switch, not ${launchAmm}`
  );
console.log(
  JSON.stringify(
    {
      action: "set_launch_amm",
      signature,
      previousLaunchAmm: launchSettings(before.data).launchAmm,
      ...launchSettings(after),
      dlmm: dlmmSettingsOutput(dlmm, after),
    },
    null,
    2
  )
);
