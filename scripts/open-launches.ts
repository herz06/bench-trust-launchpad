/**
 * Opens launches (`open_launches`, signed by the admin): from then on every
 * owner can close their trusted sale, and each close is followed by a launch
 * (docs/creator-withdrawal-model.md, Closing the trusted sale, rule 6).
 *
 * THIS CAN'T BE UNDONE. No instruction turns the switch off again, on any
 * cluster, so the script refuses to run without `--irreversible`. It needs
 * the template (set-dlmm-template.ts), frozen (freeze-template.ts), and the
 * treasury (set-treasury.ts): the program opens launches only on a template
 * that can't change anymore, so no sale closes under one template and
 * launches under another, and setting the treasury creates the account
 * Bench's half of the fees collects in, which must exist before a token can
 * go live. The script refuses, before it sends or prints anything, where one
 * of them is missing.
 *
 *   bun scripts/open-launches.ts <rpc-url> <admin-keypair.json> --irreversible
 *   bun scripts/open-launches.ts <rpc-url> --squads <vault address> --irreversible
 *
 * The keypair file is the admin's; it is read, never printed. The admin pays
 * the fee. Prints the launch settings afterwards.
 *
 * With `--squads` the admin is a multisig's vault. The script makes the same
 * checks with the vault in the admin's place, reads no key file and sends
 * nothing: it simulates the instruction and prints it as a transaction for
 * the Squads app (scripts/lib/squads-export.ts). Read the settings back
 * first, the stored template among them (scripts/checks/settings.ts).
 */
import { createSolanaRpc } from "@solana/kit";
import { getOpenLaunchesInstructionAsync } from "../app/generated/bench";
import {
  launchSettings,
  loadAdmin,
  openLaunchesProblem,
  readDlmmSettings,
  readGlobal,
  readGlobalAsAdmin,
  sendAdminInstruction,
} from "./lib/admin-transaction";
import { requireSecureRpcUrl } from "./lib/rpc-url";
import { printForSquads, requireAdminArgument } from "./lib/squads-export";

const [rpcUrl, ...afterUrl] = process.argv.slice(2);
const who = requireAdminArgument(afterUrl);
if (!rpcUrl || !who || who.rest[0] !== "--irreversible") {
  console.error(
    "usage: bun scripts/open-launches.ts <rpc-url> <admin-keypair.json> --irreversible\n" +
      "       bun scripts/open-launches.ts <rpc-url> --squads <vault address> --irreversible\n" +
      "Opening launches can't be undone: pass --irreversible to confirm."
  );
  process.exit(1);
}
// https, or http on this machine only (the second review's H-13).
requireSecureRpcUrl(rpcUrl);

const rpc = createSolanaRpc(rpcUrl);
const admin = await loadAdmin(who);
const before = await readGlobalAsAdmin(rpc, admin.signer.address, admin.label);
// What the program would refuse, said first and with what to run.
const problem = openLaunchesProblem(before.data, await readDlmmSettings(rpc));
if (problem) throw new Error(problem);

const instruction = await getOpenLaunchesInstructionAsync({
  admin: admin.signer,
});

if (admin.mode === "squads") {
  await printForSquads(rpc, {
    action: "open_launches",
    vault: admin.vault,
    instructions: [instruction],
  });
} else {
  const signature = await sendAdminInstruction(rpc, admin.key, instruction);
  console.log(
    JSON.stringify(
      {
        action: "open_launches",
        signature,
        global: before.address,
        ...launchSettings(await readGlobal(rpc)),
      },
      null,
      2
    )
  );
}
