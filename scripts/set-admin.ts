/**
 * Hands Bench's admin over to another key, in two steps (step 10, part 6;
 * docs/creator-withdrawal-model.md, Access guarantees): the admin names the
 * new admin (`set_admin`), and the new admin's own key confirms
 * (`accept_admin`). Until then the old admin stays, so a mistyped address
 * can't lock the settings. Prints the stored settings afterwards.
 *
 *   bun scripts/set-admin.ts <rpc-url> <admin-keypair.json> <new-admin-keypair.json>
 *   bun scripts/set-admin.ts <rpc-url> <admin-keypair.json> --name <new admin address>
 *   bun scripts/set-admin.ts <rpc-url> --confirm <new-admin-keypair.json>
 *   bun scripts/set-admin.ts <rpc-url> --squads <vault address> --name <new admin address>
 *   bun scripts/set-admin.ts <rpc-url> --confirm --squads <vault address>
 *
 * The first form makes both steps. The second only names the new admin: a
 * multisig confirms through its own program, not with a keypair file. The
 * third only confirms a key the admin has already named. Naming the current
 * admin again withdraws a proposal. Keypair files are read, never printed;
 * each step's signer pays its fee.
 *
 * The last two forms are for a multisig's vault: as the admin it names a new
 * admin, or, named as the new admin, it confirms. To hand the admin to a
 * multisig, the admin's key names the vault (the second form) and the vault
 * confirms (the last). With `--squads` the script makes the same checks with
 * the vault in the key's place, reads no key file and sends nothing: it
 * simulates the instruction and prints it as a transaction for the Squads
 * app (scripts/lib/squads-export.ts). Afterwards scripts/checks/settings.ts
 * reads the admin back.
 */
import {
  createNoopSigner,
  createSolanaRpc,
  isAddress,
  type Address,
} from "@solana/kit";
import {
  findGlobalPda,
  getAcceptAdminInstructionAsync,
  getSetAdminInstructionAsync,
} from "../app/generated/bench";
import {
  loadKeypair,
  readGlobal,
  readGlobalAsAdmin,
  sendAdminInstruction,
} from "./lib/admin-transaction";
import { requireSecureRpcUrl } from "./lib/rpc-url";
import { printForSquads, requireAdminArgument } from "./lib/squads-export";

const USAGE =
  "usage: bun scripts/set-admin.ts <rpc-url> <admin-keypair.json> <new-admin-keypair.json>\n" +
  "       bun scripts/set-admin.ts <rpc-url> <admin-keypair.json> --name <new admin address>\n" +
  "       bun scripts/set-admin.ts <rpc-url> --confirm <new-admin-keypair.json>\n" +
  "       bun scripts/set-admin.ts <rpc-url> --squads <vault address> --name <new admin address>\n" +
  "       bun scripts/set-admin.ts <rpc-url> --confirm --squads <vault address>";

/** Ends the script with how to call it. */
function usage(): never {
  console.error(USAGE);
  process.exit(1);
}

const args = process.argv.slice(2);
const [rpcUrl, first, second, third] = args;
if (!rpcUrl || !first || !second) usage();
// https, or http on this machine only (the second review's H-13).
requireSecureRpcUrl(rpcUrl);
const confirmOnly = first === "--confirm";
// With --squads a vault stands where a keypair file would: the admin's, or
// after --confirm the new admin's.
const who = requireAdminArgument(args.slice(confirmOnly ? 2 : 1));

if (who?.mode === "squads") {
  // What the vault is to do: name `naming` as the new admin, or, with
  // nothing to name, confirm as the new admin itself.
  let naming: Address | null = null;
  if (confirmOnly) {
    if (who.rest.length > 0) usage();
  } else {
    const [flag, newAdmin] = who.rest;
    if (flag !== "--name" || !newAdmin || !isAddress(newAdmin)) usage();
    naming = newAdmin;
  }

  const rpc = createSolanaRpc(rpcUrl);
  const vault = createNoopSigner(who.vault);
  if (naming) {
    await readGlobalAsAdmin(rpc, who.vault, "the vault");
    await printForSquads(rpc, {
      action: "set_admin",
      vault: who.vault,
      instructions: [
        await getSetAdminInstructionAsync({ admin: vault, newAdmin: naming }),
      ],
    });
  } else {
    const pending = await readGlobal(rpc);
    if (pending.pendingAdmin !== who.vault) {
      throw new Error(
        "the admin hasn't named this vault as the new admin: nothing to confirm"
      );
    }
    await printForSquads(rpc, {
      action: "accept_admin",
      vault: who.vault,
      instructions: [await getAcceptAdminInstructionAsync({ newAdmin: vault })],
    });
  }
} else {
  const nameOnly = second === "--name";
  if (nameOnly && (!third || !isAddress(third))) usage();

  const rpc = createSolanaRpc(rpcUrl);
  const before = await readGlobal(rpc);

  // The new admin's key, where it is a keypair file (not with --name).
  const newAdminSigner = nameOnly ? null : await loadKeypair(second);
  const newAdmin: Address = newAdminSigner
    ? newAdminSigner.address
    : (third as Address);

  let named: string | null = null;
  if (!confirmOnly) {
    const admin = await loadKeypair(first);
    await readGlobalAsAdmin(rpc, admin.address);
    named = await sendAdminInstruction(
      rpc,
      admin,
      await getSetAdminInstructionAsync({ admin, newAdmin })
    );
  }

  let confirmed: string | null = null;
  if (newAdminSigner) {
    const pending = await readGlobal(rpc);
    if (pending.pendingAdmin !== newAdmin) {
      throw new Error(
        "the admin hasn't named this key as the new admin: no confirmation sent"
      );
    }
    confirmed = await sendAdminInstruction(
      rpc,
      newAdminSigner,
      await getAcceptAdminInstructionAsync({ newAdmin: newAdminSigner })
    );
  }

  const after = await readGlobal(rpc);
  const [global] = await findGlobalPda();
  console.log(
    JSON.stringify(
      {
        action: [named && "set_admin", confirmed && "accept_admin"]
          .filter(Boolean)
          .join(", "),
        named,
        confirmed,
        global,
        admin: after.admin,
        pendingAdmin: after.pendingAdmin,
        previousAdmin: before.admin,
      },
      null,
      2
    )
  );
}
