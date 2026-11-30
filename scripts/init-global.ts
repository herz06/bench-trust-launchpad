/**
 * Creates Bench's global settings on a cluster (`initialize_global`, signed by the program's
 * upgrade authority), or, if they exist, changes their passkey origin (`set_passkey_origin`,
 * signed by the admin). Prints the stored settings afterwards.
 *
 *   bun scripts/init-global.ts <rpc-url> <keypair.json> <origin>
 *   bun scripts/init-global.ts http://localhost:8899 anchor/keys/bench-local-admin-keypair.json http://localhost:3002
 *   bun scripts/init-global.ts <rpc-url> --squads <vault address> <origin>
 *
 * The keypair file is the upgrade authority's (first run) or the admin's; it is read, never printed.
 *
 * With `--squads` the signer is a multisig's vault. The script reads no key file and sends
 * nothing: it simulates the instruction and prints it as a transaction for the Squads app
 * (scripts/lib/squads-export.ts). Where the settings don't exist yet, the vault must be the
 * program's upgrade authority and hold the settings account's rent, which the instruction takes
 * from it; where they exist, the vault must be their admin. The script refuses first otherwise.
 * Afterwards scripts/checks/settings.ts reads the settings back.
 */
import { createSolanaRpc } from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  fetchMaybeGlobal,
  findGlobalPda,
  getGlobalSize,
  getInitializeGlobalInstructionAsync,
  getSetPasskeyOriginInstruction,
} from "../app/generated/bench";
import { loadAdmin, sendAdminInstruction } from "./lib/admin-transaction";
import { requireSecureRpcUrl } from "./lib/rpc-url";
import {
  printForSquads,
  rentShortfall,
  requireAdminArgument,
  requireUpgradeAuthority,
} from "./lib/squads-export";

const [rpcUrl, ...afterUrl] = process.argv.slice(2);
const who = requireAdminArgument(afterUrl);
const origin = who?.rest[0];
if (!rpcUrl || !who || !origin) {
  console.error(
    "usage: bun scripts/init-global.ts <rpc-url> <keypair.json> <origin>\n" +
      "       bun scripts/init-global.ts <rpc-url> --squads <vault address> <origin>"
  );
  process.exit(1);
}
// https, or http on this machine only (the second review's H-13).
requireSecureRpcUrl(rpcUrl);

const rpc = createSolanaRpc(rpcUrl);
const admin = await loadAdmin(who);
const [global] = await findGlobalPda();
const passkeyOrigin = new TextEncoder().encode(origin);
const existing = await fetchMaybeGlobal(rpc, global);
const instruction = existing.exists
  ? getSetPasskeyOriginInstruction({
      admin: admin.signer,
      global,
      passkeyOrigin,
    })
  : await getInitializeGlobalInstructionAsync({
      authority: admin.signer,
      passkeyOrigin,
    });
const action = existing.exists ? "set_passkey_origin" : "initialize_global";

if (admin.mode === "squads") {
  if (existing.exists) {
    if (existing.data.admin !== admin.vault)
      throw new Error("the vault isn't the global settings' admin");
    await printForSquads(rpc, {
      action,
      vault: admin.vault,
      instructions: [instruction],
    });
  } else {
    // The program takes `initialize_global` from its upgrade authority alone.
    await requireUpgradeAuthority(rpc, BENCH_PROGRAM_ADDRESS, admin.vault);
    await printForSquads(rpc, {
      action,
      vault: admin.vault,
      instructions: [instruction],
      // The settings account is created at the vault's cost.
      takes: {
        lamports: await rentShortfall(rpc, global, getGlobalSize()),
        purpose: "the rent of the global settings account",
      },
    });
  }
} else {
  const signature = await sendAdminInstruction(rpc, admin.key, instruction);

  const after = await fetchMaybeGlobal(rpc, global);
  if (!after.exists)
    throw new Error("global settings not found after the transaction");
  console.log(
    JSON.stringify(
      {
        action,
        signature,
        global,
        admin: after.data.admin,
        passkeyOrigin: new TextDecoder().decode(
          after.data.passkeyOrigin.slice(0, after.data.passkeyOriginLen)
        ),
      },
      null,
      2
    )
  );
}
