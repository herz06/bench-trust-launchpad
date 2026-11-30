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
 *   bun scripts/freeze-template.ts <rpc-url> --squads <vault address> --irreversible
 *
 * The keypair file is the admin's; it is read, never printed. The admin pays
 * the fee. Prints the launch settings afterwards.
 *
 * With `--squads` the admin is a multisig's vault. The script makes the same
 * checks with the vault in the admin's place, reads no key file and sends
 * nothing: it simulates the instruction and prints it as a transaction for
 * the Squads app (scripts/lib/squads-export.ts). To set the template and
 * freeze it in one transaction of the multisig, as the outside audit asks,
 * use `set-dlmm-template.ts … --freeze --irreversible` instead.
 */
import { createSolanaRpc } from "@solana/kit";
import { getFreezeTemplateInstructionAsync } from "../app/generated/bench";
import {
  launchSettings,
  loadAdmin,
  readDlmmSettings,
  readGlobal,
  readGlobalAsAdmin,
  sendAdminInstruction,
  templateProblem,
} from "./lib/admin-transaction";
import { requireSecureRpcUrl } from "./lib/rpc-url";
import { printForSquads, requireAdminArgument } from "./lib/squads-export";

const [rpcUrl, ...afterUrl] = process.argv.slice(2);
const who = requireAdminArgument(afterUrl);
if (!rpcUrl || !who || who.rest[0] !== "--irreversible") {
  console.error(
    "usage: bun scripts/freeze-template.ts <rpc-url> <admin-keypair.json> --irreversible\n" +
      "       bun scripts/freeze-template.ts <rpc-url> --squads <vault address> --irreversible\n" +
      "Freezing the template can't be undone: pass --irreversible to confirm."
  );
  process.exit(1);
}
// https, or http on this machine only (the second review's H-13).
requireSecureRpcUrl(rpcUrl);

const rpc = createSolanaRpc(rpcUrl);
const admin = await loadAdmin(who);
const before = await readGlobalAsAdmin(rpc, admin.signer.address, admin.label);
if (before.data.templateFrozen)
  throw new Error("the template is already frozen");
const problem = templateProblem(await readDlmmSettings(rpc));
if (problem) throw new Error(problem);

const instruction = await getFreezeTemplateInstructionAsync({
  admin: admin.signer,
});

if (admin.mode === "squads") {
  await printForSquads(rpc, {
    action: "freeze_template",
    vault: admin.vault,
    instructions: [instruction],
  });
} else {
  const signature = await sendAdminInstruction(rpc, admin.key, instruction);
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
}
