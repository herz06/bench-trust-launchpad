/**
 * Freezes the template (`freeze_template`, signed by the admin): the starting
 * market cap and what follows from it can't change anymore
 * (docs/creator-withdrawal-model.md, Template, Calibration: M0 must be frozen
 * before the public mainnet launch).
 *
 * THIS CAN'T BE UNDONE, on any cluster, so the script refuses to run without
 * `--irreversible`. It needs the template (set-dlmm-template.ts).
 *
 *   bun scripts/freeze-template.ts <rpc-url> <admin-keypair.json> --irreversible
 *
 * The keypair file is the admin's; it is read, never printed. The admin pays
 * the fee. Prints the launch settings afterwards.
 */
import { createSolanaRpc } from "@solana/kit";
import { getFreezeTemplateInstructionAsync } from "../app/generated/bench";
import {
  launchSettings,
  loadKeypair,
  readDlmmSettings,
  readGlobal,
  readGlobalAsAdmin,
  sendAdminInstruction,
  templateProblem,
} from "./lib/admin-transaction";
import { requireSecureRpcUrl } from "./lib/rpc-url";

const [rpcUrl, keypairPath, flag] = process.argv.slice(2);
if (!rpcUrl || !keypairPath || flag !== "--irreversible") {
  console.error(
    "usage: bun scripts/freeze-template.ts <rpc-url> <admin-keypair.json> --irreversible\n" +
      "Freezing the template can't be undone: pass --irreversible to confirm."
  );
  process.exit(1);
}
// https, or http on this machine only (the second review's H-13).
requireSecureRpcUrl(rpcUrl);

const rpc = createSolanaRpc(rpcUrl);
const admin = await loadKeypair(keypairPath);
const before = await readGlobalAsAdmin(rpc, admin.address);
if (before.data.templateFrozen)
  throw new Error("the template is already frozen");
const problem = templateProblem(await readDlmmSettings(rpc));
if (problem) throw new Error(problem);

const signature = await sendAdminInstruction(
  rpc,
  admin,
  await getFreezeTemplateInstructionAsync({ admin })
);
console.log(
  JSON.stringify(
    {
      action: "freeze_template",
      signature,
      global: before.address,
      ...launchSettings(await readGlobal(rpc)),
    },
    null,
    2
  )
);
