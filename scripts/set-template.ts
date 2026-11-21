/**
 * Sets the template in the global settings (`set_template`, signed by the
 * admin): the starting market cap M0 every token launches at, and the two
 * numbers that follow from it, the starting price and the fee scheduler's
 * step (docs/creator-withdrawal-model.md, Template; docs/fee-schedule.md).
 * The script computes both from M0; the program checks them and computes the
 * launch liquidity itself. The admin can run it again until the template is
 * frozen (freeze-template.ts).
 *
 *   bun scripts/set-template.ts <rpc-url> <admin-keypair.json> <M0 in SOL>
 *   bun scripts/set-template.ts http://localhost:8899 anchor/keys/bench-local-admin-keypair.json 50
 *
 * The keypair file is the admin's; it is read, never printed. The admin pays
 * the fee. Prints the launch settings afterwards.
 */
import { createSolanaRpc } from "@solana/kit";
import {
  AMM_DLMM_PRO,
  getSetTemplateInstructionAsync,
} from "../app/generated/bench";
import { launchTemplate, solToLamports } from "../app/lib/launch-template";
import {
  dlmmSettingsOutput,
  launchSettings,
  loadKeypair,
  readDlmmSettings,
  readGlobal,
  readGlobalAsAdmin,
  sendAdminInstruction,
} from "./lib/admin-transaction";

const [rpcUrl, keypairPath, startingMarketCapSol] = process.argv.slice(2);
if (!rpcUrl || !keypairPath || !startingMarketCapSol) {
  console.error(
    "usage: bun scripts/set-template.ts <rpc-url> <admin-keypair.json> <M0 in SOL>"
  );
  process.exit(1);
}

const template = launchTemplate(solToLamports(startingMarketCapSol));
const rpc = createSolanaRpc(rpcUrl);
const admin = await loadKeypair(keypairPath);
const before = await readGlobalAsAdmin(rpc, admin.address);
if (before.data.templateFrozen)
  throw new Error("the template is frozen and can't change anymore");

const signature = await sendAdminInstruction(
  rpc,
  admin,
  await getSetTemplateInstructionAsync({
    admin,
    startingMarketCap: template.startingMarketCap,
    sqrtMinPrice: template.sqrtMinPrice,
    feeSqrtPriceStepBps: template.feeSqrtPriceStepBps,
  })
);
const after = await readGlobal(rpc);
// The program computes the launch liquidity itself: it must be the same number.
if (after.launchLiquidity !== template.launchLiquidity)
  throw new Error(
    `the program stored launch liquidity ${after.launchLiquidity}, the script computed ${template.launchLiquidity}`
  );
// A DLMM Pro template set for the old M0 no longer holds: while new launches
// go to DLMM Pro, every launch stops until it is set again.
const dlmm = dlmmSettingsOutput(await readDlmmSettings(rpc), after);
console.log(
  JSON.stringify(
    {
      action: "set_template",
      signature,
      global: before.address,
      previous: launchSettings(before.data),
      ...launchSettings(after),
      dlmm,
    },
    null,
    2
  )
);
if (dlmm.readiness === "stale")
  console.error(
    after.launchAmm === AMM_DLMM_PRO
      ? "New launches go to DLMM Pro, and its template was set for the old starting market cap: no launch runs until scripts/set-dlmm-template.ts sets it again."
      : "The DLMM Pro template was set for the old starting market cap: run scripts/set-dlmm-template.ts again before new launches go to DLMM Pro."
  );
